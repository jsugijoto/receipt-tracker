-- ==============================================================================
-- RECEIPT TRACKER — DATABASE SCHEMA (PostgreSQL / Supabase)
-- Run this in your Supabase SQL Editor: Dashboard -> SQL Editor -> New Query
-- ==============================================================================

-- 1. Create Receipts Table
CREATE TABLE IF NOT EXISTS public.receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    vendor_name VARCHAR(255) NOT NULL,
    transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
    total_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    tax_amount NUMERIC(10, 2) DEFAULT 0.00,
    tip_amount NUMERIC(10, 2) DEFAULT 0.00,
    category VARCHAR(100) DEFAULT 'General',
    image_url TEXT,
    raw_ocr_json JSONB,
    notes TEXT,
    tags TEXT[],
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. Create Receipt Line Items Table
CREATE TABLE IF NOT EXISTS public.receipt_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id UUID NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
    item_description VARCHAR(255) NOT NULL,
    quantity NUMERIC(10, 2) DEFAULT 1.0,
    unit_price NUMERIC(10, 2),
    total_price NUMERIC(10, 2) NOT NULL,
    category VARCHAR(100),
    created_at TIMESTAMPTZ DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 3. High-Performance Indexes
CREATE INDEX IF NOT EXISTS idx_receipts_user_id ON public.receipts(user_id);
CREATE INDEX IF NOT EXISTS idx_receipts_date ON public.receipts(transaction_date DESC);
CREATE INDEX IF NOT EXISTS idx_receipts_vendor ON public.receipts(vendor_name);
CREATE INDEX IF NOT EXISTS idx_receipt_items_receipt_id ON public.receipt_items(receipt_id);

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.receipt_items ENABLE ROW LEVEL SECURITY;

-- 5. RLS Policies for Receipts (Users can only see & manage their own receipts)
CREATE POLICY "Users can view their own receipts"
    ON public.receipts FOR SELECT
    USING (auth.uid() = user_id);

CREATE POLICY "Users can insert their own receipts"
    ON public.receipts FOR INSERT
    WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update their own receipts"
    ON public.receipts FOR UPDATE
    USING (auth.uid() = user_id);

CREATE POLICY "Users can delete their own receipts"
    ON public.receipts FOR DELETE
    USING (auth.uid() = user_id);

-- 6. RLS Policies for Receipt Items (Controlled via the parent receipt's user_id)
CREATE POLICY "Users can view their own receipt items"
    ON public.receipt_items FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.receipts
            WHERE public.receipts.id = public.receipt_items.receipt_id
            AND public.receipts.user_id = auth.uid()
        )
    );

CREATE POLICY "Users can insert items for their own receipts"
    ON public.receipt_items FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.receipts
            WHERE public.receipts.id = public.receipt_items.receipt_id
            AND public.receipts.user_id = auth.uid()
        )
    );

CREATE POLICY "Users can update items for their own receipts"
    ON public.receipt_items FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM public.receipts
            WHERE public.receipts.id = public.receipt_items.receipt_id
            AND public.receipts.user_id = auth.uid()
        )
    );

CREATE POLICY "Users can delete items for their own receipts"
    ON public.receipt_items FOR DELETE
    USING (
        EXISTS (
            SELECT 1 FROM public.receipts
            WHERE public.receipts.id = public.receipt_items.receipt_id
            AND public.receipts.user_id = auth.uid()
        )
    );

-- 7. Supabase Storage Bucket Setup & Security
-- Creates the 'receipts' storage bucket if it doesn't exist
INSERT INTO storage.buckets (id, name, public)
VALUES ('receipts', 'receipts', false)
ON CONFLICT (id) DO NOTHING;

-- Storage Policy: Users can view their own receipt files (stored in a folder named after their user ID)
CREATE POLICY "Users can read their own receipt images"
    ON storage.objects FOR SELECT
    USING (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);

-- Storage Policy: Users can upload their receipt images to their user ID folder
CREATE POLICY "Users can upload their own receipt images"
    ON storage.objects FOR INSERT
    WITH CHECK (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);

-- Storage Policy: Users can delete their own receipt images
CREATE POLICY "Users can delete their own receipt images"
    ON storage.objects FOR DELETE
    USING (bucket_id = 'receipts' AND (storage.foldername(name))[1] = auth.uid()::text);

-- 8. Migration for existing databases: add the tags column the app writes.
-- Safe to re-run. Also backfills any tags stashed in raw_ocr_json while the
-- column was missing.
ALTER TABLE public.receipts ADD COLUMN IF NOT EXISTS tags TEXT[];

UPDATE public.receipts
SET tags = ARRAY(SELECT jsonb_array_elements_text(raw_ocr_json -> 'tags'))
WHERE tags IS NULL
  AND jsonb_typeof(raw_ocr_json -> 'tags') = 'array';

NOTIFY pgrst, 'reload schema';

-- 9. Migration for existing databases: add the tip_amount column.
-- Safe to re-run. Backfills from raw_ocr_json where tip was stashed while
-- the column was missing, then infers tip on dining receipts where
-- total - items - tax is a tip-sized gap. Receipts where old OCR folded
-- tip into tax have no gap and are left alone (re-scan to fix those).
ALTER TABLE public.receipts ADD COLUMN IF NOT EXISTS tip_amount NUMERIC(10, 2) DEFAULT 0.00;

UPDATE public.receipts
SET tip_amount = (raw_ocr_json ->> 'tip_amount')::numeric
WHERE COALESCE(tip_amount, 0) = 0
  AND jsonb_typeof(raw_ocr_json -> 'tip_amount') = 'number';

WITH items AS (
  SELECT r.id,
         COALESCE(SUM((it ->> 'total_price')::numeric), 0) AS items_sum
  FROM public.receipts r
  LEFT JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.raw_ocr_json -> 'items') = 'array'
         THEN r.raw_ocr_json -> 'items' ELSE '[]'::jsonb END
  ) it ON true
  GROUP BY r.id
)
UPDATE public.receipts r
SET tip_amount = ROUND(r.total_amount - i.items_sum - COALESCE(r.tax_amount, 0), 2)
FROM items i
WHERE i.id = r.id
  AND COALESCE(r.tip_amount, 0) = 0
  AND r.category ILIKE '%dining%'
  AND i.items_sum > 0
  AND r.total_amount - i.items_sum - COALESCE(r.tax_amount, 0) > 0.02
  AND r.total_amount - i.items_sum - COALESCE(r.tax_amount, 0) <= i.items_sum * 0.6;

NOTIFY pgrst, 'reload schema';

-- 10. AI usage log: one row per Gemini/Gemma request attempt, so the
-- app can show free-quota headroom in Settings and stop at 95% of each
-- model's free daily limit. Safe to re-run. Until this runs, tracking
-- fails open (scans work, counts just don't show).
CREATE TABLE IF NOT EXISTS public.ai_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  label TEXT,
  ok BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_usage_user_model_created_idx
  ON public.ai_usage (user_id, model, created_at DESC);

ALTER TABLE public.ai_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own ai usage" ON public.ai_usage;
CREATE POLICY "Users can view their own ai usage"
  ON public.ai_usage FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own ai usage" ON public.ai_usage;
CREATE POLICY "Users can insert their own ai usage"
  ON public.ai_usage FOR INSERT WITH CHECK (auth.uid() = user_id);

NOTIFY pgrst, 'reload schema';

-- 11. Collections (folders) for trips/projects, shared Splitwise-style.
-- One primary folder per receipt; tags stay flexible labels. Members
-- have roles (owner/editor/viewer), invite by email (pending until
-- that email signs up / accepts), paid_by + splits + settlements for
-- who-owes-whom. Safe to re-run.
CREATE TABLE IF NOT EXISTS public.collections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  emoji TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS collection_id UUID
    REFERENCES public.collections(id) ON DELETE SET NULL;
ALTER TABLE public.receipts ADD COLUMN IF NOT EXISTS paid_by UUID;
ALTER TABLE public.receipts ADD COLUMN IF NOT EXISTS paid_by_email TEXT;
ALTER TABLE public.receipts ADD COLUMN IF NOT EXISTS paid_by_member_id UUID;

CREATE INDEX IF NOT EXISTS idx_receipts_collection_id
  ON public.receipts(collection_id);
CREATE INDEX IF NOT EXISTS idx_collections_user_id
  ON public.collections(user_id);

CREATE TABLE IF NOT EXISTS public.collection_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id UUID NOT NULL REFERENCES public.collections(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT,
  display_name TEXT,
  is_guest BOOLEAN NOT NULL DEFAULT false,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner', 'editor', 'viewer')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
  invited_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS collection_members_collection_email_idx
  ON public.collection_members (collection_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS collection_members_user_idx
  ON public.collection_members (user_id);
CREATE INDEX IF NOT EXISTS collection_members_email_idx
  ON public.collection_members (lower(email));

CREATE TABLE IF NOT EXISTS public.receipt_splits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id UUID NOT NULL REFERENCES public.receipts(id) ON DELETE CASCADE,
  collection_id UUID REFERENCES public.collections(id) ON DELETE CASCADE,
  user_id UUID,
  member_id UUID REFERENCES public.collection_members(id) ON DELETE CASCADE,
  email TEXT,
  share_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS receipt_splits_receipt_member_idx
  ON public.receipt_splits (receipt_id, member_id) WHERE member_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  collection_id UUID NOT NULL REFERENCES public.collections(id) ON DELETE CASCADE,
  from_email TEXT,
  to_email TEXT,
  from_member_id UUID REFERENCES public.collection_members(id) ON DELETE SET NULL,
  to_member_id UUID REFERENCES public.collection_members(id) ON DELETE SET NULL,
  amount NUMERIC(10, 2) NOT NULL,
  note TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS settlements_collection_idx
  ON public.settlements (collection_id, created_at DESC);

-- Backfill owner membership + stashed collection ids.
INSERT INTO public.collection_members (collection_id, user_id, email, role, status)
SELECT c.id, c.user_id, u.email, 'owner', 'accepted'
FROM public.collections c JOIN auth.users u ON u.id = c.user_id
ON CONFLICT (collection_id, lower(email)) WHERE email IS NOT NULL DO NOTHING;

UPDATE public.receipts
SET collection_id = (raw_ocr_json ->> 'collection_id')::uuid
WHERE collection_id IS NULL
  AND raw_ocr_json ->> 'collection_id' ~ '^[0-9a-f-]{36}$'
  AND EXISTS (
    SELECT 1 FROM public.collections c
    WHERE c.id = (raw_ocr_json ->> 'collection_id')::uuid
  );

-- Membership helpers (security definer avoids RLS recursion).
CREATE OR REPLACE FUNCTION public.collection_role(cid UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM public.collections c
                 WHERE c.id = cid AND c.user_id = auth.uid()) THEN 'owner'
    ELSE (SELECT m.role FROM public.collection_members m
          WHERE m.collection_id = cid AND m.status = 'accepted'
            AND (m.user_id = auth.uid()
                 OR lower(m.email) = lower(coalesce(auth.jwt() ->> 'email', '')))
          LIMIT 1)
  END;
$$;

CREATE OR REPLACE FUNCTION public.is_collection_member(cid UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.collection_role(cid) IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.can_edit_collection(cid UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.collection_role(cid) IN ('owner', 'editor');
$$;

-- Invite by email: links existing user, else pending until they join.
CREATE OR REPLACE FUNCTION public.invite_to_collection(
  p_collection UUID, p_email TEXT, p_role TEXT DEFAULT 'editor',
  p_claim_member_id UUID DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email TEXT := lower(trim(p_email));
  v_user UUID;
  v_row public.collection_members;
BEGIN
  IF public.collection_role(p_collection) NOT IN ('owner', 'editor') THEN
    RAISE EXCEPTION 'Only folder owners/editors can invite';
  END IF;
  IF p_role NOT IN ('editor', 'viewer') THEN
    RAISE EXCEPTION 'Role must be editor or viewer';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = v_email LIMIT 1;
  -- Claim a guest: keep the member row (and its splits/settlements/
  -- paid_by history), just attach the real account to it.
  IF p_claim_member_id IS NOT NULL THEN
    UPDATE public.collection_members
    SET email = v_email, user_id = v_user, is_guest = false, role = p_role,
        status = CASE WHEN v_user IS NULL THEN 'pending' ELSE 'accepted' END,
        invited_by = auth.uid()
    WHERE id = p_claim_member_id AND collection_id = p_collection AND is_guest
    RETURNING * INTO v_row;
    IF v_row.id IS NOT NULL THEN RETURN to_jsonb(v_row); END IF;
  END IF;
  INSERT INTO public.collection_members
    (collection_id, user_id, email, role, status, invited_by)
  VALUES (p_collection, v_user, v_email, p_role,
          CASE WHEN v_user IS NULL THEN 'pending' ELSE 'accepted' END, auth.uid())
  ON CONFLICT (collection_id, lower(email)) WHERE email IS NOT NULL DO UPDATE
    SET role = CASE WHEN public.collection_members.role = 'owner'
                    THEN 'owner' ELSE EXCLUDED.role END,
        user_id = coalesce(public.collection_members.user_id, EXCLUDED.user_id),
        status = CASE WHEN coalesce(public.collection_members.user_id, EXCLUDED.user_id) IS NULL
                      THEN 'pending' ELSE 'accepted' END
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

-- Add a guest participant by name only (no account needed).
CREATE OR REPLACE FUNCTION public.add_guest_to_collection(
  p_collection UUID, p_name TEXT
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.collection_members;
BEGIN
  IF public.collection_role(p_collection) NOT IN ('owner', 'editor') THEN
    RAISE EXCEPTION 'Only folder owners/editors can add guests';
  END IF;
  INSERT INTO public.collection_members
    (collection_id, display_name, is_guest, role, status, invited_by)
  VALUES (p_collection, trim(p_name), true, 'viewer', 'accepted', auth.uid())
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

-- Claim pending invites for the signed-in email.
CREATE OR REPLACE FUNCTION public.accept_pending_invites()
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n INTEGER;
BEGIN
  UPDATE public.collection_members
  SET user_id = auth.uid(), status = 'accepted'
  WHERE status = 'pending'
    AND lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

ALTER TABLE public.collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collection_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.receipt_splits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settlements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owners manage own collections" ON public.collections;
CREATE POLICY "Owners manage own collections" ON public.collections
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Members view shared collections" ON public.collections;
CREATE POLICY "Members view shared collections" ON public.collections
  FOR SELECT USING (public.is_collection_member(id));
DROP POLICY IF EXISTS "Editors rename shared collections" ON public.collections;
CREATE POLICY "Editors rename shared collections" ON public.collections
  FOR UPDATE USING (public.can_edit_collection(id))
  WITH CHECK (public.can_edit_collection(id));

DROP POLICY IF EXISTS "Members view folder members" ON public.collection_members;
CREATE POLICY "Members view folder members" ON public.collection_members
  FOR SELECT USING (
    public.is_collection_member(collection_id)
    OR lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
DROP POLICY IF EXISTS "Owners manage folder members" ON public.collection_members;
CREATE POLICY "Owners manage folder members" ON public.collection_members
  FOR ALL USING (public.collection_role(collection_id) = 'owner')
  WITH CHECK (public.collection_role(collection_id) = 'owner');
DROP POLICY IF EXISTS "Invitees accept own invite" ON public.collection_members;
CREATE POLICY "Invitees accept own invite" ON public.collection_members
  FOR UPDATE USING (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')))
  WITH CHECK (lower(email) = lower(coalesce(auth.jwt() ->> 'email', '')));

-- Shared-folder receipts: members see, editors/owners write.
DROP POLICY IF EXISTS "Members view folder receipts" ON public.receipts;
CREATE POLICY "Members view folder receipts" ON public.receipts
  FOR SELECT USING (
    collection_id IS NOT NULL AND public.is_collection_member(collection_id)
  );
DROP POLICY IF EXISTS "Editors add folder receipts" ON public.receipts;
CREATE POLICY "Editors add folder receipts" ON public.receipts
  FOR INSERT WITH CHECK (
    user_id = auth.uid() AND collection_id IS NOT NULL
    AND public.can_edit_collection(collection_id)
  );
DROP POLICY IF EXISTS "Editors update folder receipts" ON public.receipts;
CREATE POLICY "Editors update folder receipts" ON public.receipts
  FOR UPDATE USING (
    collection_id IS NOT NULL AND public.can_edit_collection(collection_id)
  ) WITH CHECK (
    collection_id IS NOT NULL AND public.can_edit_collection(collection_id)
  );
DROP POLICY IF EXISTS "Members view folder receipt items" ON public.receipt_items;
CREATE POLICY "Members view folder receipt items" ON public.receipt_items
  FOR SELECT USING (EXISTS (
    SELECT 1 FROM public.receipts r WHERE r.id = receipt_id
      AND r.collection_id IS NOT NULL
      AND public.is_collection_member(r.collection_id)
  ));
DROP POLICY IF EXISTS "Editors manage folder receipt items" ON public.receipt_items;
CREATE POLICY "Editors manage folder receipt items" ON public.receipt_items
  FOR ALL USING (EXISTS (
    SELECT 1 FROM public.receipts r WHERE r.id = receipt_id
      AND r.collection_id IS NOT NULL
      AND public.can_edit_collection(r.collection_id)
  )) WITH CHECK (EXISTS (
    SELECT 1 FROM public.receipts r WHERE r.id = receipt_id
      AND r.collection_id IS NOT NULL
      AND public.can_edit_collection(r.collection_id)
  ));

DROP POLICY IF EXISTS "Members view splits" ON public.receipt_splits;
CREATE POLICY "Members view splits" ON public.receipt_splits
  FOR SELECT USING (collection_id IS NOT NULL AND public.is_collection_member(collection_id));
DROP POLICY IF EXISTS "Editors manage splits" ON public.receipt_splits;
CREATE POLICY "Editors manage splits" ON public.receipt_splits
  FOR ALL USING (collection_id IS NOT NULL AND public.can_edit_collection(collection_id))
  WITH CHECK (collection_id IS NOT NULL AND public.can_edit_collection(collection_id));

DROP POLICY IF EXISTS "Members view settlements" ON public.settlements;
CREATE POLICY "Members view settlements" ON public.settlements
  FOR SELECT USING (public.is_collection_member(collection_id));
DROP POLICY IF EXISTS "Editors add settlements" ON public.settlements;
CREATE POLICY "Editors add settlements" ON public.settlements
  FOR INSERT WITH CHECK (public.can_edit_collection(collection_id));
DROP POLICY IF EXISTS "Owners delete settlements" ON public.settlements;
CREATE POLICY "Owners delete settlements" ON public.settlements
  FOR DELETE USING (public.collection_role(collection_id) = 'owner');

NOTIFY pgrst, 'reload schema';

-- 12. Venmo usernames for settle-up links. Charge/Pay buttons build
-- https://venmo.com/?txn=charge|pay&recipients=<user>&amount=<x>
-- &note=<memo>&audience=private (prefilled, user confirms in Venmo).
-- Safe to re-run.
ALTER TABLE public.collection_members
  ADD COLUMN IF NOT EXISTS venmo_username TEXT;

-- Set a member/guest username: folder owner/editors, or the member
-- themself. Security definer so only this column is writable this way.
CREATE OR REPLACE FUNCTION public.set_member_venmo(
  p_member UUID, p_username TEXT
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.collection_members;
  v_clean TEXT := nullif(regexp_replace(trim(coalesce(p_username, '')), '^@+', ''), '');
BEGIN
  SELECT * INTO v_row FROM public.collection_members WHERE id = p_member;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'Member not found';
  END IF;
  IF public.collection_role(v_row.collection_id) NOT IN ('owner', 'editor')
     AND v_row.user_id IS DISTINCT FROM auth.uid()
     AND lower(coalesce(v_row.email, '')) <> lower(coalesce(auth.jwt() ->> 'email', '')) THEN
    RAISE EXCEPTION 'Only folder owners/editors can set Venmo usernames';
  END IF;
  IF v_clean IS NOT NULL AND v_clean !~ '^[A-Za-z0-9][A-Za-z0-9_-]{1,30}$' THEN
    RAISE EXCEPTION 'Invalid Venmo username';
  END IF;
  UPDATE public.collection_members
  SET venmo_username = v_clean
  WHERE id = p_member
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

NOTIFY pgrst, 'reload schema';

-- 13. Split a single receipt without a folder. Splitting reuses all
-- the folder machinery (members/guests, splits, settlements, Venmo)
-- via a hidden collection tied to just that receipt: kind='single',
-- excluded from folder lists. Deleting the receipt cascades it away.
-- Safe to re-run.
ALTER TABLE public.collections
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'folder';
ALTER TABLE public.collections
  ADD COLUMN IF NOT EXISTS single_receipt_id UUID
    REFERENCES public.receipts(id) ON DELETE CASCADE;
DO $$ BEGIN
  ALTER TABLE public.collections
    ADD CONSTRAINT collections_kind_check CHECK (kind IN ('folder', 'single'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS collections_single_receipt_idx
  ON public.collections (single_receipt_id)
  WHERE single_receipt_id IS NOT NULL;

-- Get or create the split group for one receipt. If the receipt is
-- already in a folder, that folder is the split group (returned as
-- is_single=false) and nothing changes. Otherwise a hidden single
-- collection is created, the receipt owner becomes its owner member
-- (Venmo username carried over from Settings), and the receipt is
-- pointed at it with paid_by defaulting to the owner.
CREATE OR REPLACE FUNCTION public.ensure_single_receipt_collection(
  p_receipt UUID
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_receipt public.receipts;
  v_collection public.collections;
  v_member public.collection_members;
  v_venmo TEXT;
BEGIN
  SELECT * INTO v_receipt FROM public.receipts WHERE id = p_receipt;
  IF v_receipt.id IS NULL THEN
    RAISE EXCEPTION 'Receipt not found';
  END IF;
  IF v_receipt.user_id IS DISTINCT FROM auth.uid()
     AND NOT (v_receipt.collection_id IS NOT NULL
              AND public.can_edit_collection(v_receipt.collection_id)) THEN
    RAISE EXCEPTION 'Only the receipt owner can split it';
  END IF;

  IF v_receipt.collection_id IS NOT NULL THEN
    SELECT * INTO v_collection FROM public.collections
    WHERE id = v_receipt.collection_id;
    RETURN jsonb_build_object(
      'collection', to_jsonb(v_collection),
      'is_single', coalesce(v_collection.kind, 'folder') = 'single'
    );
  END IF;

  SELECT nullif(regexp_replace(
           trim(coalesce(raw_user_meta_data ->> 'venmo_username', '')), '^@+', ''), '')
    INTO v_venmo
  FROM auth.users WHERE id = v_receipt.user_id;

  BEGIN
    INSERT INTO public.collections (user_id, name, kind, single_receipt_id)
    VALUES (v_receipt.user_id,
            'Split: ' || coalesce(nullif(trim(v_receipt.vendor_name), ''), 'receipt'),
            'single', v_receipt.id)
    RETURNING * INTO v_collection;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_collection FROM public.collections
    WHERE single_receipt_id = v_receipt.id;
  END;

  INSERT INTO public.collection_members
    (collection_id, user_id, email, role, status, venmo_username)
  SELECT v_collection.id, v_receipt.user_id, u.email, 'owner', 'accepted', v_venmo
  FROM auth.users u WHERE u.id = v_receipt.user_id
  ON CONFLICT (collection_id, lower(email)) WHERE email IS NOT NULL
  DO UPDATE SET venmo_username =
    coalesce(public.collection_members.venmo_username, EXCLUDED.venmo_username)
  RETURNING * INTO v_member;

  UPDATE public.receipts
  SET collection_id = v_collection.id,
      paid_by_member_id = coalesce(paid_by_member_id, v_member.id),
      paid_by_email = coalesce(paid_by_email, v_member.email),
      raw_ocr_json = coalesce(raw_ocr_json, '{}'::jsonb)
        || jsonb_build_object('single_split_collection_id', v_collection.id)
  WHERE id = v_receipt.id;

  RETURN jsonb_build_object(
    'collection', to_jsonb(v_collection),
    'is_single', true,
    'owner_member_id', v_member.id
  );
END;
$$;

NOTIFY pgrst, 'reload schema';

-- 14. Profile display names, shown instead of email in folder
-- members, paid-by, splits and balances. Safe to re-run.
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users manage own profile" ON public.profiles;
CREATE POLICY "Users manage own profile" ON public.profiles
  FOR ALL USING (auth.uid() = id) WITH CHECK (auth.uid() = id);
DROP POLICY IF EXISTS "Folder members view profiles" ON public.profiles;
CREATE POLICY "Folder members view profiles" ON public.profiles
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.collection_members m
            WHERE m.user_id = public.profiles.id
              AND public.is_collection_member(m.collection_id))
  );

-- Backfill Jonathan, and stamp member rows from profiles/metadata.
INSERT INTO public.profiles (id, email, display_name)
SELECT id, email,
       coalesce(nullif(trim(raw_user_meta_data ->> 'display_name'), ''),
                CASE WHEN lower(email) IN ('j2sugijoto@gmail.com','jonathan.sugijoto@gmail.com')
                          OR lower(email) LIKE '%sugijoto%' THEN 'Jonathan' END)
FROM auth.users
ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      display_name = coalesce(public.profiles.display_name, EXCLUDED.display_name),
      updated_at = now();

UPDATE public.collection_members m
SET display_name = p.display_name
FROM public.profiles p
WHERE p.display_name IS NOT NULL
  AND (m.user_id = p.id OR lower(coalesce(m.email,'')) = lower(coalesce(p.email,'')))
  AND coalesce(m.display_name, '') <> p.display_name;

NOTIFY pgrst, 'reload schema';

-- 15. Shared AI quota + list indexes. Gemini free limits are per
-- Google project, so with friends/family on the app the daily count
-- has to cover every user, not just the caller. This RPC returns
-- only the count, no rows. Safe to re-run.
CREATE OR REPLACE FUNCTION public.ai_usage_today(p_model TEXT, p_since TIMESTAMPTZ)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*)::int FROM public.ai_usage
  WHERE model = p_model AND created_at >= p_since;
$$;
REVOKE ALL ON FUNCTION public.ai_usage_today(TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ai_usage_today(TEXT, TIMESTAMPTZ) TO authenticated;

CREATE INDEX IF NOT EXISTS ai_usage_model_created_idx
  ON public.ai_usage (model, created_at DESC);
CREATE INDEX IF NOT EXISTS receipts_user_date_idx
  ON public.receipts (user_id, transaction_date DESC);

NOTIFY pgrst, 'reload schema';

-- 16. Security hardening for a small invite-only group (about 10
-- people). RLS policies are permissive-OR, so several rules that
-- policies cannot express (immutable owner, folder integrity,
-- member-role changes) are enforced with triggers below. Safe to
-- re-run. Run this before deploying the matching app code.
--
-- Invite-only: public sign-up may stay enabled in Supabase Auth so
-- friends can create accounts, but a new account cannot create
-- receipts/folders, upload images, or spend AI quota until its
-- confirmed email is allowlisted here or invited to a folder.
CREATE TABLE IF NOT EXISTS public.allowed_emails (
  email TEXT PRIMARY KEY CHECK (email = lower(email) AND email LIKE '%@%.%'),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.allowed_emails ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: only security-definer helpers read it.
REVOKE ALL ON public.allowed_emails FROM PUBLIC, anon, authenticated;
-- Keep-alive ping only: anon may attempt a head count on receipts;
-- authenticated-only RLS policies return zero rows to anon.
GRANT SELECT ON public.receipts TO anon;

INSERT INTO public.allowed_emails (email, note)
SELECT lower(email), 'existing account at hardening time'
FROM auth.users
WHERE email IS NOT NULL AND email LIKE '%@%.%'
ON CONFLICT (email) DO NOTHING;
INSERT INTO public.allowed_emails (email, note)
SELECT DISTINCT lower(email), 'existing folder invite'
FROM public.collection_members
WHERE email IS NOT NULL AND email LIKE '%@%.%'
ON CONFLICT (email) DO NOTHING;

CREATE OR REPLACE FUNCTION public.confirmed_jwt_email()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN ''
    ELSE coalesce((
      SELECT lower(u.email) FROM auth.users u
      WHERE u.id = auth.uid() AND u.email_confirmed_at IS NOT NULL
    ), '')
  END;
$$;

CREATE OR REPLACE FUNCTION public.is_allowed_user()
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL
     AND public.confirmed_jwt_email() <> ''
     AND (
       EXISTS (SELECT 1 FROM public.allowed_emails a
               WHERE a.email = public.confirmed_jwt_email())
       OR EXISTS (SELECT 1 FROM public.collection_members m
                  WHERE lower(coalesce(m.email, '')) = public.confirmed_jwt_email())
     );
$$;

-- Membership must never match an anonymous/empty-email JWT.
CREATE OR REPLACE FUNCTION public.collection_role(cid UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN NULL
    WHEN EXISTS (SELECT 1 FROM public.collections c
                 WHERE c.id = cid AND c.user_id = auth.uid()) THEN 'owner'
    ELSE (SELECT m.role FROM public.collection_members m
          WHERE m.collection_id = cid AND m.status = 'accepted'
            AND (m.user_id = auth.uid()
                 OR (public.confirmed_jwt_email() <> ''
                     AND lower(coalesce(m.email, '')) = public.confirmed_jwt_email()))
          LIMIT 1)
  END;
$$;

-- Invites: validate the email, keep existing accounts pending until
-- they sign in and claim, and never let an editor change an existing
-- member's role (owner only, via direct member update).
CREATE OR REPLACE FUNCTION public.invite_to_collection(
  p_collection UUID, p_email TEXT, p_role TEXT DEFAULT 'editor',
  p_claim_member_id UUID DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_email TEXT := lower(trim(coalesce(p_email, '')));
  v_user UUID;
  v_row public.collection_members;
  v_existing public.collection_members;
BEGIN
  IF public.collection_role(p_collection) NOT IN ('owner', 'editor') THEN
    RAISE EXCEPTION 'Only folder owners/editors can invite';
  END IF;
  IF p_role NOT IN ('editor', 'viewer') THEN
    RAISE EXCEPTION 'Role must be editor or viewer';
  END IF;
  IF v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' OR length(v_email) > 254 THEN
    RAISE EXCEPTION 'Enter a valid email address';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = v_email LIMIT 1;
  IF p_claim_member_id IS NOT NULL THEN
    UPDATE public.collection_members
    SET email = v_email, user_id = v_user, is_guest = false, role = p_role,
        status = 'pending', invited_by = auth.uid()
    WHERE id = p_claim_member_id AND collection_id = p_collection AND is_guest
    RETURNING * INTO v_row;
    IF v_row.id IS NOT NULL THEN RETURN to_jsonb(v_row); END IF;
  END IF;
  SELECT * INTO v_existing FROM public.collection_members
  WHERE collection_id = p_collection AND lower(coalesce(email, '')) = v_email
  LIMIT 1;
  IF v_existing.id IS NOT NULL THEN
    -- Already a member/invitee: editors cannot promote or demote.
    IF public.collection_role(p_collection) = 'owner'
       AND v_existing.role <> 'owner' THEN
      UPDATE public.collection_members SET role = p_role
      WHERE id = v_existing.id RETURNING * INTO v_row;
      RETURN to_jsonb(v_row);
    END IF;
    RETURN to_jsonb(v_existing);
  END IF;
  INSERT INTO public.collection_members
    (collection_id, user_id, email, role, status, invited_by)
  VALUES (p_collection, v_user, v_email, p_role, 'pending', auth.uid())
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.add_guest_to_collection(
  p_collection UUID, p_name TEXT
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.collection_members;
BEGIN
  IF public.collection_role(p_collection) NOT IN ('owner', 'editor') THEN
    RAISE EXCEPTION 'Only folder owners/editors can add guests';
  END IF;
  IF length(trim(coalesce(p_name, ''))) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Guest name must be 1-80 characters';
  END IF;
  INSERT INTO public.collection_members
    (collection_id, display_name, is_guest, role, status, invited_by)
  VALUES (p_collection, trim(p_name), true, 'viewer', 'accepted', auth.uid())
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

-- Claim only with a confirmed email matching the invite.
CREATE OR REPLACE FUNCTION public.accept_pending_invites()
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n INTEGER;
BEGIN
  IF auth.uid() IS NULL OR public.confirmed_jwt_email() = '' THEN
    RETURN 0;
  END IF;
  UPDATE public.collection_members
  SET user_id = auth.uid(), status = 'accepted'
  WHERE status = 'pending'
    AND lower(coalesce(email, '')) = public.confirmed_jwt_email();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

-- Display name: only my own member rows, only that column.
CREATE OR REPLACE FUNCTION public.set_my_display_name(p_name TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_name TEXT := left(trim(coalesce(p_name, '')), 60);
BEGIN
  IF auth.uid() IS NULL OR v_name = '' THEN
    RAISE EXCEPTION 'Name cannot be empty';
  END IF;
  UPDATE public.collection_members SET display_name = v_name
  WHERE user_id = auth.uid()
     OR (public.confirmed_jwt_email() <> ''
         AND lower(coalesce(email, '')) = public.confirmed_jwt_email());
  RETURN v_name;
END;
$$;

-- AI usage rows are written only through this RPC: model allowlist,
-- server timestamp, and a per-user burst cap so fake rows cannot be
-- used to exhaust the shared free quota.
CREATE OR REPLACE FUNCTION public.log_ai_usage(
  p_model TEXT, p_label TEXT, p_ok BOOLEAN
) RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN false; END IF;
  IF p_model NOT IN ('gemini-3.5-flash-lite', 'gemini-3.1-flash-lite',
                     'gemma-4-26b-a4b-it', 'gemini-3.6-flash') THEN
    RETURN false;
  END IF;
  IF (SELECT count(*) FROM public.ai_usage
      WHERE user_id = auth.uid() AND created_at > now() - interval '60 seconds') >= 30 THEN
    RETURN false;
  END IF;
  INSERT INTO public.ai_usage (user_id, model, label, ok, created_at)
  VALUES (auth.uid(), p_model, left(coalesce(p_label, ''), 40), coalesce(p_ok, true), now());
  RETURN true;
END;
$$;

-- Policy tightening.
DROP POLICY IF EXISTS "Invitees accept own invite" ON public.collection_members;
DROP POLICY IF EXISTS "Users can insert their own ai usage" ON public.ai_usage;

DROP POLICY IF EXISTS "Users can insert their own receipts" ON public.receipts;
CREATE POLICY "Users can insert their own receipts" ON public.receipts
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND public.is_allowed_user());
DROP POLICY IF EXISTS "Editors add folder receipts" ON public.receipts;
CREATE POLICY "Editors add folder receipts" ON public.receipts
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND collection_id IS NOT NULL
              AND public.can_edit_collection(collection_id)
              AND public.is_allowed_user());

DROP POLICY IF EXISTS "Owners manage own collections" ON public.collections;
CREATE POLICY "Owners manage own collections" ON public.collections
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id AND public.is_allowed_user());

DROP POLICY IF EXISTS "Members view folder members" ON public.collection_members;
CREATE POLICY "Members view folder members" ON public.collection_members
  FOR SELECT TO authenticated
  USING (public.is_collection_member(collection_id)
         OR (public.confirmed_jwt_email() <> ''
             AND lower(coalesce(email, '')) = public.confirmed_jwt_email()));

DROP POLICY IF EXISTS "Users can upload their own receipt images" ON storage.objects;
CREATE POLICY "Users can upload their own receipt images" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'receipts'
              AND (storage.foldername(name))[1] = auth.uid()::text
              AND public.is_allowed_user());
-- Shared-folder members can view that folder's receipt images
-- (previously only the uploader could, so shared photos were broken).
DROP POLICY IF EXISTS "Members read folder receipt images" ON storage.objects;
CREATE POLICY "Members read folder receipt images" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'receipts' AND EXISTS (
    SELECT 1 FROM public.receipts r
    WHERE r.image_url = storage.objects.name
      AND r.collection_id IS NOT NULL
      AND public.is_collection_member(r.collection_id)
  ));

-- Private bucket, receipt-sized files only.
UPDATE storage.buckets
SET public = false,
    file_size_limit = 10485760,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp',
                               'image/heic', 'image/heif', 'application/pdf']
WHERE id = 'receipts';

-- Every app policy is authenticated-only; anon gets RLS-empty
-- results (the keep-alive ping still works) and no table grants.
DO $$
DECLARE p RECORD;
BEGIN
  FOR p IN SELECT schemaname, tablename, policyname FROM pg_policies
           WHERE schemaname = 'public'
              OR (schemaname = 'storage' AND tablename = 'objects')
  LOOP
    EXECUTE format('ALTER POLICY %I ON %I.%I TO authenticated',
                   p.policyname, p.schemaname, p.tablename);
  END LOOP;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
REVOKE ALL ON public.allowed_emails FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;

-- Trigger guards for invariants permissive policies cannot express.
CREATE OR REPLACE FUNCTION public.guard_collection_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  NEW.name := left(trim(coalesce(NEW.name, '')), 120);
  IF NEW.name = '' THEN RAISE EXCEPTION 'Folder name cannot be empty'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'single' THEN
      -- Only ensure_single_receipt_collection creates these.
      IF NOT EXISTS (SELECT 1 FROM public.receipts r
                     WHERE r.id = NEW.single_receipt_id AND r.user_id = NEW.user_id) THEN
        RAISE EXCEPTION 'Invalid split group';
      END IF;
    ELSIF NEW.user_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Folder owner must be the signed-in user';
    END IF;
    RETURN NEW;
  END IF;
  -- Owner, kind, and split target never change through the API;
  -- editors may only rename.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.single_receipt_id IS DISTINCT FROM OLD.single_receipt_id THEN
    RAISE EXCEPTION 'Folder ownership cannot be changed';
  END IF;
  IF auth.uid() IS DISTINCT FROM OLD.user_id
     AND (NEW.emoji IS DISTINCT FROM OLD.emoji
          OR NEW.created_at IS DISTINCT FROM OLD.created_at) THEN
    RAISE EXCEPTION 'Editors can only rename a folder';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_receipt_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Receipt owner must be the signed-in user';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'Receipt ownership cannot be changed';
  END IF;
  -- Filing into a folder requires edit rights there (the plain
  -- own-receipt insert/update policies alone would allow filing
  -- into someone else's folder).
  IF NEW.collection_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.collection_id IS DISTINCT FROM OLD.collection_id)
     AND NOT public.can_edit_collection(NEW.collection_id) THEN
    RAISE EXCEPTION 'You cannot file receipts in that folder';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.collection_id IS NULL AND OLD.collection_id IS NOT NULL
     AND auth.uid() IS DISTINCT FROM OLD.user_id
     AND NOT public.can_edit_collection(OLD.collection_id) THEN
    RAISE EXCEPTION 'You cannot remove that receipt from its folder';
  END IF;
  -- Payer must belong to the receipt's folder; clear stale payer
  -- when moving between folders instead of failing the move.
  IF NEW.paid_by_member_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.collection_members m
    WHERE m.id = NEW.paid_by_member_id AND m.collection_id = NEW.collection_id
  ) THEN
    NEW.paid_by_member_id := NULL;
    NEW.paid_by_email := NULL;
    NEW.paid_by := NULL;
  END IF;
  -- Stored image is a private storage path in the owner's folder,
  -- never an arbitrary URL (blocks stored-URL/SSRF tricks).
  IF NEW.image_url IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.image_url IS DISTINCT FROM OLD.image_url)
     AND NEW.image_url !~ ('^' || NEW.user_id::text || '/[A-Za-z0-9._-]+$') THEN
    RAISE EXCEPTION 'Invalid receipt image path';
  END IF;
  IF length(coalesce(NEW.notes, '')) > 10000
     OR pg_column_size(coalesce(NEW.raw_ocr_json, '{}'::jsonb)) > 262144 THEN
    RAISE EXCEPTION 'Receipt data is too large';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_member_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_owner UUID;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.email IS NOT NULL THEN
    NEW.email := lower(trim(NEW.email));
    IF NEW.email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
      RAISE EXCEPTION 'Enter a valid email address';
    END IF;
  END IF;
  IF NEW.display_name IS NOT NULL THEN
    NEW.display_name := left(trim(NEW.display_name), 80);
  END IF;
  SELECT user_id INTO v_owner FROM public.collections WHERE id = NEW.collection_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.role = 'owner' AND (NEW.user_id IS DISTINCT FROM v_owner OR NEW.is_guest) THEN
      RAISE EXCEPTION 'Only the folder creator can be its owner';
    END IF;
    IF NEW.is_guest AND (NEW.email IS NOT NULL OR NEW.user_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Guests have no account or email';
    END IF;
    IF NEW.status = 'pending' AND NEW.email IS NULL THEN
      RAISE EXCEPTION 'Pending invites need an email';
    END IF;
    IF NEW.status = 'accepted' AND NOT NEW.is_guest AND NEW.user_id IS NULL THEN
      RAISE EXCEPTION 'Accepted members need an account';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.collection_id IS DISTINCT FROM OLD.collection_id THEN
    RAISE EXCEPTION 'Members cannot move between folders';
  END IF;
  -- Claim transition (accept_pending_invites / guest claim): only
  -- identity fields move, and only to the confirmed signed-in email
  -- or by a folder owner/editor claiming a guest for an invitee.
  IF (NEW.email IS DISTINCT FROM OLD.email
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.is_guest IS DISTINCT FROM OLD.is_guest
      OR NEW.status IS DISTINCT FROM OLD.status)
     AND NOT (
       (OLD.status = 'pending' AND NEW.status = 'accepted'
        AND NEW.user_id = auth.uid()
        AND lower(coalesce(NEW.email, '')) = public.confirmed_jwt_email()
        AND NEW.role = OLD.role AND NEW.is_guest = OLD.is_guest)
       OR (OLD.is_guest AND NOT NEW.is_guest AND NEW.status = 'pending'
           AND public.collection_role(OLD.collection_id) IN ('owner', 'editor'))
     ) THEN
    RAISE EXCEPTION 'Member identity cannot be changed';
  END IF;
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    IF OLD.role = 'owner' OR NEW.role = 'owner' THEN
      RAISE EXCEPTION 'Folder ownership cannot be transferred';
    END IF;
    -- Role changes: folder owner only, except the guest-claim above.
    IF auth.uid() IS DISTINCT FROM v_owner
       AND NOT (OLD.is_guest AND NOT NEW.is_guest AND NEW.status = 'pending'
                AND public.collection_role(OLD.collection_id) IN ('owner', 'editor')) THEN
      RAISE EXCEPTION 'Only the folder owner can change roles';
    END IF;
  END IF;
  -- Non-owners may only change their own display name / Venmo.
  IF auth.uid() IS DISTINCT FROM v_owner
     AND public.collection_role(OLD.collection_id) NOT IN ('owner', 'editor')
     AND OLD.user_id IS DISTINCT FROM auth.uid()
     AND lower(coalesce(OLD.email, '')) <> public.confirmed_jwt_email() THEN
    RAISE EXCEPTION 'You cannot edit that member';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_member_delete()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- The owner row goes away only with the folder itself (cascade:
  -- the collection row is already gone by then).
  IF auth.uid() IS NOT NULL AND OLD.role = 'owner'
     AND EXISTS (SELECT 1 FROM public.collections WHERE id = OLD.collection_id) THEN
    RAISE EXCEPTION 'The folder owner cannot be removed';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_split_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_member public.collection_members;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.share_amount < 0 OR NEW.share_amount > 100000 THEN
    RAISE EXCEPTION 'Invalid share amount';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.receipts r
                 WHERE r.id = NEW.receipt_id AND r.collection_id = NEW.collection_id) THEN
    RAISE EXCEPTION 'Split receipt is not in that folder';
  END IF;
  IF NEW.member_id IS NOT NULL THEN
    SELECT * INTO v_member FROM public.collection_members WHERE id = NEW.member_id;
    IF v_member.id IS NULL OR v_member.collection_id IS DISTINCT FROM NEW.collection_id THEN
      RAISE EXCEPTION 'Split member is not in that folder';
    END IF;
    NEW.user_id := v_member.user_id;
    NEW.email := v_member.email;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_settlement_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_from public.collection_members; v_to public.collection_members;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.amount <= 0 OR NEW.amount > 100000 THEN
    RAISE EXCEPTION 'Invalid settlement amount';
  END IF;
  SELECT * INTO v_from FROM public.collection_members WHERE id = NEW.from_member_id;
  SELECT * INTO v_to FROM public.collection_members WHERE id = NEW.to_member_id;
  IF v_from.id IS NULL OR v_to.id IS NULL
     OR v_from.collection_id IS DISTINCT FROM NEW.collection_id
     OR v_to.collection_id IS DISTINCT FROM NEW.collection_id
     OR NEW.from_member_id = NEW.to_member_id THEN
    RAISE EXCEPTION 'Settlement members must both be in that folder';
  END IF;
  NEW.from_email := v_from.email;
  NEW.to_email := v_to.email;
  NEW.created_by := auth.uid();
  NEW.note := left(coalesce(NEW.note, ''), 200);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_profile_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF NEW.id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'You can only edit your own profile';
  END IF;
  NEW.email := nullif(public.confirmed_jwt_email(), '');
  NEW.display_name := left(trim(coalesce(NEW.display_name, '')), 60);
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_item_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.receipt_id IS DISTINCT FROM OLD.receipt_id THEN
    RAISE EXCEPTION 'Line items cannot move between receipts';
  END IF;
  IF abs(coalesce(NEW.total_price, 0)) > 100000
     OR abs(coalesce(NEW.quantity, 0)) > 10000 THEN
    RAISE EXCEPTION 'Invalid line item amount';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_collection_write ON public.collections;
CREATE TRIGGER guard_collection_write
  BEFORE INSERT OR UPDATE ON public.collections
  FOR EACH ROW EXECUTE FUNCTION public.guard_collection_write();
DROP TRIGGER IF EXISTS guard_receipt_write ON public.receipts;
CREATE TRIGGER guard_receipt_write
  BEFORE INSERT OR UPDATE ON public.receipts
  FOR EACH ROW EXECUTE FUNCTION public.guard_receipt_write();
DROP TRIGGER IF EXISTS guard_member_write ON public.collection_members;
CREATE TRIGGER guard_member_write
  BEFORE INSERT OR UPDATE ON public.collection_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_member_write();
DROP TRIGGER IF EXISTS guard_member_delete ON public.collection_members;
CREATE TRIGGER guard_member_delete
  BEFORE DELETE ON public.collection_members
  FOR EACH ROW EXECUTE FUNCTION public.guard_member_delete();
DROP TRIGGER IF EXISTS guard_split_write ON public.receipt_splits;
CREATE TRIGGER guard_split_write
  BEFORE INSERT OR UPDATE ON public.receipt_splits
  FOR EACH ROW EXECUTE FUNCTION public.guard_split_write();
DROP TRIGGER IF EXISTS guard_settlement_write ON public.settlements;
CREATE TRIGGER guard_settlement_write
  BEFORE INSERT OR UPDATE ON public.settlements
  FOR EACH ROW EXECUTE FUNCTION public.guard_settlement_write();
DROP TRIGGER IF EXISTS guard_profile_write ON public.profiles;
CREATE TRIGGER guard_profile_write
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_write();
DROP TRIGGER IF EXISTS guard_item_write ON public.receipt_items;
CREATE TRIGGER guard_item_write
  BEFORE INSERT OR UPDATE ON public.receipt_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_item_write();

-- RPCs/helpers: authenticated only, never anon/public.
REVOKE ALL ON FUNCTION public.collection_role(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_collection_member(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_edit_collection(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.invite_to_collection(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.add_guest_to_collection(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.accept_pending_invites() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_member_venmo(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ensure_single_receipt_collection(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ai_usage_today(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.confirmed_jwt_email() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_allowed_user() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_my_display_name(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.log_ai_usage(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.collection_role(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_collection_member(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_edit_collection(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.invite_to_collection(UUID, TEXT, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.add_guest_to_collection(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.accept_pending_invites() TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_member_venmo(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_single_receipt_collection(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ai_usage_today(TEXT, TIMESTAMPTZ) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirmed_jwt_email() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_allowed_user() TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_my_display_name(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_ai_usage(TEXT, TEXT, BOOLEAN) TO authenticated;

NOTIFY pgrst, 'reload schema';

-- 17. Forwarding-address email import (Cloudflare Email Routing -> Worker
-- -> signed webhook -> this RPC). No Gmail OAuth, no service-role key:
-- the webhook calls ingest_forwarded_email as anon, and the per-address
-- token (stored only as a SHA-256 hash) is the credential. Run this
-- section once in the Supabase SQL Editor.
CREATE TABLE IF NOT EXISTS public.email_import_addresses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    label TEXT NOT NULL CHECK (label IN ('Personal','Business')),
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL,
    sender_allowlist TEXT[] NOT NULL DEFAULT '{}',
    auto_save BOOLEAN NOT NULL DEFAULT false,
    enabled BOOLEAN NOT NULL DEFAULT true,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, label)
);
CREATE TABLE IF NOT EXISTS public.email_import_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    address_id UUID REFERENCES public.email_import_addresses(id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    message_id TEXT NOT NULL DEFAULT '',
    from_addr TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    parsed JSONB NOT NULL DEFAULT '{}'::jsonb,
    attachment JSONB,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','saved','discarded')),
    receipt_id UUID REFERENCES public.receipts(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_queue_dedupe
  ON public.email_import_queue(user_id, message_id) WHERE message_id <> '';
CREATE INDEX IF NOT EXISTS idx_email_queue_user_status
  ON public.email_import_queue(user_id, status, created_at DESC);
ALTER TABLE public.email_import_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_import_queue ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "own email import addresses" ON public.email_import_addresses;
CREATE POLICY "own email import addresses" ON public.email_import_addresses
  FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "update own email import addresses" ON public.email_import_addresses;
CREATE POLICY "update own email import addresses" ON public.email_import_addresses
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "delete own email import addresses" ON public.email_import_addresses;
CREATE POLICY "delete own email import addresses" ON public.email_import_addresses
  FOR DELETE USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "own email import queue" ON public.email_import_queue;
CREATE POLICY "own email import queue" ON public.email_import_queue
  FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "update own email import queue" ON public.email_import_queue;
CREATE POLICY "update own email import queue" ON public.email_import_queue
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "delete own email import queue" ON public.email_import_queue;
CREATE POLICY "delete own email import queue" ON public.email_import_queue
  FOR DELETE USING (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.guard_email_address_write()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
       OR NEW.label IS DISTINCT FROM OLD.label THEN
      RAISE EXCEPTION 'Address identity cannot be changed; rotate instead';
    END IF;
    NEW.sender_allowlist := ARRAY(
      SELECT DISTINCT lower(trim(x)) FROM unnest(coalesce(NEW.sender_allowlist,'{}')) x
      WHERE trim(x) <> '' LIMIT 50);
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_email_address_write ON public.email_import_addresses;
CREATE TRIGGER guard_email_address_write BEFORE UPDATE ON public.email_import_addresses
  FOR EACH ROW EXECUTE FUNCTION public.guard_email_address_write();

-- Create or rotate an address; plaintext token returned ONCE, hash stored.
CREATE OR REPLACE FUNCTION public.create_email_import_address(p_label TEXT)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_token TEXT; v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in first'; END IF;
  IF p_label NOT IN ('Personal','Business') THEN RAISE EXCEPTION 'Bad label'; END IF;
  IF NOT public.is_allowed_user() THEN RAISE EXCEPTION 'Account not invited yet'; END IF;
  v_token := replace(gen_random_uuid()::text,'-','') || replace(gen_random_uuid()::text,'-','');
  INSERT INTO public.email_import_addresses (user_id,label,token_hash,token_hint)
  VALUES (v_uid,p_label,encode(sha256(v_token::bytea),'hex'),right(v_token,4))
  ON CONFLICT (user_id,label) DO UPDATE
    SET token_hash = EXCLUDED.token_hash, token_hint = EXCLUDED.token_hint, enabled = true;
  RETURN v_token;
END;
$$;

CREATE OR REPLACE FUNCTION public.ingest_forwarded_email(p_token TEXT, p_payload JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_addr public.email_import_addresses;
  v_queue_id UUID; v_receipt_id UUID; v_existing UUID;
  v_parsed JSONB := coalesce(p_payload->'parsed','{}'::jsonb);
  v_senders TEXT[]; v_allowed BOOLEAN;
BEGIN
  SELECT * INTO v_addr FROM public.email_import_addresses
   WHERE token_hash = encode(sha256(coalesce(p_token,'')::bytea),'hex') AND enabled;
  IF v_addr.id IS NULL THEN RETURN jsonb_build_object('ok',false,'error','unknown address'); END IF;
  -- Sender allowlist: any candidate (From, X-Forwarded-For, Resent-From)
  -- may match, because Gmail auto-forward keeps the merchant as From.
  IF coalesce(array_length(v_addr.sender_allowlist,1),0) > 0 THEN
    SELECT coalesce(array_agg(lower(x)),'{}') INTO v_senders
      FROM jsonb_array_elements_text(coalesce(p_payload->'senders','[]'::jsonb)) x;
    v_allowed := EXISTS (
      SELECT 1 FROM unnest(v_addr.sender_allowlist) a, unnest(v_senders) s
       WHERE s LIKE '%' || a || '%');
    IF NOT v_allowed THEN RETURN jsonb_build_object('ok',false,'error','sender not allowlisted'); END IF;
  END IF;
  -- Abuse caps per address.
  IF (SELECT count(*) FROM public.email_import_queue
       WHERE address_id = v_addr.id AND created_at > now() - interval '1 hour') >= 30
     OR (SELECT count(*) FROM public.email_import_queue
       WHERE address_id = v_addr.id AND created_at > now() - interval '1 day') >= 100 THEN
    RETURN jsonb_build_object('ok',false,'error','rate limited');
  END IF;
  IF coalesce(p_payload->>'message_id','') <> '' THEN
    SELECT id INTO v_existing FROM public.email_import_queue
     WHERE user_id = v_addr.user_id AND message_id = p_payload->>'message_id';
    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object('ok',true,'duplicate',true,'queue_id',v_existing);
    END IF;
  END IF;
  INSERT INTO public.email_import_queue
    (user_id,address_id,label,message_id,from_addr,subject,parsed,attachment)
  VALUES (v_addr.user_id,v_addr.id,v_addr.label,
    left(coalesce(p_payload->>'message_id',''),300),
    left(coalesce(p_payload->>'from',''),300),
    left(coalesce(p_payload->>'subject',''),300),
    v_parsed, p_payload->'attachment')
  RETURNING id INTO v_queue_id;
  UPDATE public.email_import_addresses SET last_used_at = now() WHERE id = v_addr.id;
  -- Auto-save only confident deterministic parses; anything else waits
  -- in the preview queue. No AI quota is spent by the webhook.
  IF v_addr.auto_save AND coalesce((p_payload->>'confident')::boolean,false)
     AND coalesce((v_parsed->>'total_amount')::numeric,0) > 0 THEN
    INSERT INTO public.receipts
      (user_id,vendor_name,transaction_date,total_amount,tax_amount,tip_amount,
       category,notes,raw_ocr_json)
    VALUES (v_addr.user_id,
      left(coalesce(nullif(v_parsed->>'vendor_name',''),'Unknown Vendor'),255),
      coalesce(nullif(v_parsed->>'transaction_date','')::date, CURRENT_DATE),
      (v_parsed->>'total_amount')::numeric,
      coalesce((v_parsed->>'tax_amount')::numeric,0),
      coalesce((v_parsed->>'tip_amount')::numeric,0),
      coalesce(nullif(v_parsed->>'category',''),'Other'),
      left(coalesce(v_parsed->>'notes','Forwarded email receipt'),500),
      v_parsed || jsonb_build_object('tip_aware',true,'email_source',
        jsonb_build_object('subject',p_payload->>'subject','from',p_payload->>'from',
                           'message_id',p_payload->>'message_id','forwarded',true)))
    RETURNING id INTO v_receipt_id;
    INSERT INTO public.receipt_items (receipt_id,item_description,quantity,unit_price,total_price,category)
    SELECT v_receipt_id, left(i->>'item_description',255),
           coalesce((i->>'quantity')::numeric,1),
           nullif(i->>'unit_price','')::numeric,
           coalesce((i->>'total_price')::numeric,0), i->>'category'
      FROM jsonb_array_elements(coalesce(v_parsed->'items','[]'::jsonb)) i
     LIMIT 100;
    UPDATE public.email_import_queue
       SET status='saved', receipt_id=v_receipt_id, attachment=NULL
     WHERE id = v_queue_id;
    RETURN jsonb_build_object('ok',true,'saved',true,'receipt_id',v_receipt_id,'queue_id',v_queue_id);
  END IF;
  RETURN jsonb_build_object('ok',true,'queued',true,'queue_id',v_queue_id);
END;
$$;
REVOKE ALL ON FUNCTION public.create_email_import_address(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_email_import_address(TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.ingest_forwarded_email(TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ingest_forwarded_email(TEXT, JSONB) TO anon, authenticated;
NOTIFY pgrst, 'reload schema';
