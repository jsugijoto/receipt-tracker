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
