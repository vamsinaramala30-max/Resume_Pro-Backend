-- ============================================================================
-- Migration 005: Phase 4 AI Cover Letters Persistence
-- ============================================================================
-- Safe & idempotent: uses CREATE TABLE IF NOT EXISTS.
-- Preserves all existing tables and data.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.cover_letters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  resume_id UUID REFERENCES public.resumes(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT 'Untitled Cover Letter',
  target_role TEXT NOT NULL DEFAULT '',
  company_name TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT 'professional',
  subject TEXT NOT NULL DEFAULT '',
  greeting TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  sign_off TEXT NOT NULL DEFAULT '',
  highlights_used JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cover_letters_user_updated
  ON public.cover_letters(user_id, updated_at DESC);

ALTER TABLE public.cover_letters ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'cover_letters'
      AND policyname = 'Service role manages cover letters'
  ) THEN
    CREATE POLICY "Service role manages cover letters"
      ON public.cover_letters
      FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;
END $$;
