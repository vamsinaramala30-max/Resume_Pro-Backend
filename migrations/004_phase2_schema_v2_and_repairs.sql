-- ============================================================================
-- Migration 004: Phase 2 Schema v2, User Repairs, Versioning & AI Usage Logs
-- ============================================================================
-- Safe & idempotent: uses ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS.
-- Preserves all existing users, resumes, payments, and subscribers.
--
-- MANUAL SUPABASE OPERATIONS REQUIRED AFTER RUNNING THIS MIGRATION:
-- 1) In Supabase Dashboard -> Storage -> New Bucket:
--      Name: avatars
--      Public bucket: ON (so resume avatar URLs render cleanly without expiring)
--      Allowed MIME types: image/jpeg, image/png, image/webp
--      Max file size: 2 MB
-- 2) Grant database-managed owner access to your own account (replace email):
--      UPDATE public.users
--      SET role = 'owner',
--          plan = 'PRO',
--          subscription_status = 'active',
--          subscription_end_date = NULL
--      WHERE email = 'your-owner-email@example.com';
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Repair public.users columns missing when 001 ran before 003
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS account_status TEXT DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS phone TEXT,
  ADD COLUMN IF NOT EXISTS bio TEXT,
  ADD COLUMN IF NOT EXISTS location TEXT,
  ADD COLUMN IF NOT EXISTS profession TEXT,
  ADD COLUMN IF NOT EXISTS preferences JSONB DEFAULT '{}'::jsonb;

-- Ensure role constraint / index supports owner & admin cleanly
CREATE INDEX IF NOT EXISTS idx_users_role ON public.users(role);

-- 2) Extend public.resumes for v2 schema, templates, sharing, soft delete & ATS score
ALTER TABLE public.resumes
  ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS template_id TEXT NOT NULL DEFAULT 'modern',
  ADD COLUMN IF NOT EXISTS is_master BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS share_slug TEXT,
  ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ats_score INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_resumes_user_active
  ON public.resumes(user_id, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_resumes_share_slug_unique
  ON public.resumes(share_slug)
  WHERE share_slug IS NOT NULL;

-- 3) Create public.resume_versions for snapshots & safe v1 backups
CREATE TABLE IF NOT EXISTS public.resume_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  resume_id UUID NOT NULL REFERENCES public.resumes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL,
  label TEXT DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 2,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rv_resume_version
  ON public.resume_versions(resume_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_rv_user_id
  ON public.resume_versions(user_id);

ALTER TABLE public.resume_versions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'resume_versions'
      AND policyname = 'Users can select own resume versions'
  ) THEN
    CREATE POLICY "Users can select own resume versions"
      ON public.resume_versions
      FOR SELECT
      USING (auth.uid() = user_id);
  END IF;
END $$;

-- 4) Create public.ai_usage_logs for per-user quota tracking & telemetry
CREATE TABLE IF NOT EXISTS public.ai_usage_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'success',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_user_created
  ON public.ai_usage_logs(user_id, created_at DESC);

ALTER TABLE public.ai_usage_logs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'ai_usage_logs'
      AND policyname = 'Service role manages ai usage logs'
  ) THEN
    CREATE POLICY "Service role manages ai usage logs"
      ON public.ai_usage_logs
      FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;
END $$;

-- 5) Harden public.payments idempotency
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_payment_id_unique
  ON public.payments(payment_id)
  WHERE payment_id IS NOT NULL;
