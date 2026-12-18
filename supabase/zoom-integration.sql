-- Zoom integration tables and columns
-- Run this in Supabase SQL Editor

-- 1. Add Zoom columns to bookings table
ALTER TABLE public.bookings
ADD COLUMN IF NOT EXISTS zoom_join_url TEXT,
ADD COLUMN IF NOT EXISTS zoom_meeting_id TEXT,
ADD COLUMN IF NOT EXISTS zoom_start_url TEXT;

-- 2. Create zoom_tokens table for secure token storage
CREATE TABLE IF NOT EXISTS public.zoom_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL, -- email of the admin user (e.g., 'admin@ksefinserve.com')
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at BIGINT NOT NULL, -- Unix timestamp in milliseconds
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index for faster lookups
CREATE INDEX IF NOT EXISTS idx_zoom_tokens_expires_at ON public.zoom_tokens(expires_at);

-- UNIQUE constraint on user_id, required by the UPSERT ... ON CONFLICT (user_id)
-- used by the Netlify functions. A plain index is NOT enough for ON CONFLICT.
-- Dedupe first so this can be re-run safely on a table that already has rows.
DELETE FROM public.zoom_tokens t
USING public.zoom_tokens t2
WHERE t.user_id = t2.user_id
  AND t.id <> t2.id
  AND t.updated_at < t2.updated_at;

ALTER TABLE public.zoom_tokens
  DROP CONSTRAINT IF EXISTS zoom_tokens_user_id_key;
ALTER TABLE public.zoom_tokens
  ADD CONSTRAINT zoom_tokens_user_id_key UNIQUE (user_id);

-- RLS policies
ALTER TABLE public.zoom_tokens ENABLE ROW LEVEL SECURITY;

-- Service role can do everything (for Netlify functions)
CREATE POLICY "Service role full access" ON public.zoom_tokens
  FOR ALL USING (auth.role() = 'service_role');

-- Admin users can read their own tokens
CREATE POLICY "Admin can read own tokens" ON public.zoom_tokens
  FOR SELECT USING (auth.jwt() ->> 'email' = user_id);

-- Admin users can insert/update their own tokens
CREATE POLICY "Admin can manage own tokens" ON public.zoom_tokens
  FOR INSERT WITH CHECK (auth.jwt() ->> 'email' = user_id);

CREATE POLICY "Admin can update own tokens" ON public.zoom_tokens
  FOR UPDATE USING (auth.jwt() ->> 'email' = user_id);

-- Updated at trigger
CREATE OR REPLACE FUNCTION public.update_zoom_tokens_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS update_zoom_tokens_updated_at ON public.zoom_tokens;
CREATE TRIGGER update_zoom_tokens_updated_at
  BEFORE UPDATE ON public.zoom_tokens
  FOR EACH ROW EXECUTE FUNCTION public.update_zoom_tokens_updated_at();

-- 3. Updated at trigger for bookings (if not exists)
CREATE OR REPLACE FUNCTION public.update_bookings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS update_bookings_updated_at ON public.bookings;
CREATE TRIGGER update_bookings_updated_at
  BEFORE UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.update_bookings_updated_at();