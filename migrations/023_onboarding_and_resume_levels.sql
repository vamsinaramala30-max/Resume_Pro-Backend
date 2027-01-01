-- Migration 023: Adaptive career onboarding & resume creation levels/formats
-- Safe & idempotent: preserves all existing career_profiles and resumes rows.

BEGIN;

-- 1. Extend career_profiles for adaptive branching onboarding & save-and-resume
ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS user_category TEXT,
  ADD COLUMN IF NOT EXISTS onboarding_status TEXT NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS onboarding_step INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS onboarding_answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS recommended_level TEXT,
  ADD COLUMN IF NOT EXISTS recommended_format TEXT;

-- Backfill onboarding_status for users who already completed onboarding
UPDATE public.career_profiles
SET onboarding_status = 'completed'
WHERE onboarding_completed_at IS NOT NULL
  AND onboarding_status = 'not_started';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'career_profiles_onboarding_status_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_onboarding_status_check
      CHECK (onboarding_status IN ('not_started', 'in_progress', 'completed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'career_profiles_recommended_level_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_recommended_level_check
      CHECK (recommended_level IS NULL OR recommended_level IN ('basic', 'standard', 'advanced'));
  END IF;
END $$;

-- 2. Extend resumes with indexed level, format, and user_category metadata
ALTER TABLE public.resumes
  ADD COLUMN IF NOT EXISTS resume_level TEXT NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS resume_format TEXT NOT NULL DEFAULT 'ats_friendly',
  ADD COLUMN IF NOT EXISTS user_category TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'resumes_resume_level_check'
  ) THEN
    ALTER TABLE public.resumes
      ADD CONSTRAINT resumes_resume_level_check
      CHECK (resume_level IN ('basic', 'standard', 'advanced'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'resumes_resume_format_check'
  ) THEN
    ALTER TABLE public.resumes
      ADD CONSTRAINT resumes_resume_format_check
      CHECK (resume_format IN (
        'chronological', 'functional', 'combination', 'ats_friendly',
        'academic_cv', 'technical', 'executive', 'international'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_resumes_user_level
  ON public.resumes (user_id, resume_level)
  WHERE deleted_at IS NULL;

COMMIT;
