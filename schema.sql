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
