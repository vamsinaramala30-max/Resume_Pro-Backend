
-- ============================================================
-- Resume Pro: Dedicated Career Profile Database
-- Independent Phase 2 database repair
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Ensure the timestamp function exists.
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Create the master career profile.
CREATE TABLE IF NOT EXISTS public.career_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  user_id UUID NOT NULL UNIQUE
    REFERENCES public.users(id) ON DELETE CASCADE,

  headline TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',

  phone TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',

  website TEXT NOT NULL DEFAULT '',
  linkedin TEXT NOT NULL DEFAULT '',
  github TEXT NOT NULL DEFAULT '',

  links JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_roles JSONB NOT NULL DEFAULT '[]'::jsonb,

  career_interests JSONB NOT NULL DEFAULT '[]'::jsonb,
  preferred_locations JSONB NOT NULL DEFAULT '[]'::jsonb,
  work_mode TEXT NOT NULL DEFAULT 'unspecified',

  years_experience INTEGER,

  experience JSONB NOT NULL DEFAULT '[]'::jsonb,
  education JSONB NOT NULL DEFAULT '[]'::jsonb,
  skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  projects JSONB NOT NULL DEFAULT '[]'::jsonb,
  certifications JSONB NOT NULL DEFAULT '[]'::jsonb,
  achievements JSONB NOT NULL DEFAULT '[]'::jsonb,
  languages JSONB NOT NULL DEFAULT '[]'::jsonb,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT career_profiles_work_mode_check
    CHECK (work_mode IN (
      'remote', 'hybrid', 'onsite',
      'flexible', 'unspecified'
    ))
);

-- Ensure required columns exist if the table already existed.
ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS career_interests JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preferred_locations JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS work_mode TEXT NOT NULL DEFAULT 'unspecified';

-- Ensure the work mode constraint exists.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.career_profiles'::regclass
      AND conname = 'career_profiles_work_mode_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_work_mode_check
      CHECK (work_mode IN (
        'remote', 'hybrid', 'onsite',
        'flexible', 'unspecified'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_career_profiles_user_id
  ON public.career_profiles(user_id);

ALTER TABLE public.career_profiles ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'career_profiles'
      AND policyname = 'Service role manages career profiles'
  ) THEN
    CREATE POLICY "Service role manages career profiles"
      ON public.career_profiles
      FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;
END $$;

-- Create or replace the timestamp trigger safely.
DROP TRIGGER IF EXISTS update_career_profiles_updated_at
  ON public.career_profiles;

CREATE TRIGGER update_career_profiles_updated_at
  BEFORE UPDATE ON public.career_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

NOTIFY pgrst, 'reload schema';
