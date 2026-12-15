-- ============================================================================
-- Migration 007: Phase 2 Unified Career Profile Extensions
-- ============================================================================
-- Prerequisite: Migrations 001-006 applied (specifically public.career_profiles
-- from 006_phase5_career_workspace.sql and public.update_updated_at_column()
-- from 001/003).
--
-- Safe & idempotent:
-- - Does NOT rerun 001-006.
-- - Does NOT drop tables, delete records, or modify users/resumes/payments.
-- - Adds missing career preferences columns (career_interests,
--   preferred_locations, work_mode) and an updated_at trigger to
--   public.career_profiles.
-- ============================================================================

ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS career_interests JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preferred_locations JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS work_mode TEXT NOT NULL DEFAULT 'unspecified';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'career_profiles'
      AND con.conname = 'career_profiles_work_mode_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_work_mode_check
      CHECK (work_mode IN ('remote', 'hybrid', 'onsite', 'flexible', 'unspecified'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'update_career_profiles_updated_at'
  ) THEN
    CREATE TRIGGER update_career_profiles_updated_at
      BEFORE UPDATE ON public.career_profiles
      FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
  END IF;
END $$;
