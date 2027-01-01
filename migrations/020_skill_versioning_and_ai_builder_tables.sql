-- ============================================================================
-- Migration 020: Skill Versioning, Prerequisites, Test Configs & AI Builder Tables
-- ============================================================================
-- Prerequisite: Migrations 001..019 (safe & idempotent; preserves all existing data).
-- Safe Recovery / Forward-Fix Policy:
--   - Do NOT execute destructive DROP TABLE commands in production.
--   - Reuses existing skill_catalog, assessment_questions, and security_audit_logs.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Skill Prerequisites (directed dependency graph on skill_catalog)
CREATE TABLE IF NOT EXISTS public.skill_prerequisites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  prerequisite_skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  is_strict BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (skill_id, prerequisite_skill_id),
  CHECK (skill_id <> prerequisite_skill_id)
);
CREATE INDEX IF NOT EXISTS idx_skill_prerequisites_skill_id
  ON public.skill_prerequisites(skill_id);

-- 2) Skill Versions (immutable snapshots of skill_catalog metadata)
CREATE TABLE IF NOT EXISTS public.skill_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  snapshot JSONB NOT NULL,
  change_summary TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (skill_id, version_number)
);
CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_ver
  ON public.skill_versions(skill_id, version_number DESC);

-- 3) Assessment Test Configurations (reusable presets per skill or skill+role)
CREATE TABLE IF NOT EXISTS public.assessment_test_configurations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  role_id UUID REFERENCES public.professional_roles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  difficulty_mode TEXT NOT NULL DEFAULT 'comprehensive'
    CHECK (difficulty_mode IN ('beginner', 'intermediate', 'advanced', 'comprehensive')),
  question_count INTEGER NOT NULL DEFAULT 8 CHECK (question_count BETWEEN 1 AND 50),
  time_limit_seconds INTEGER NOT NULL DEFAULT 900 CHECK (time_limit_seconds >= 0),
  passing_score_percent INTEGER NOT NULL DEFAULT 50 CHECK (passing_score_percent BETWEEN 1 AND 100),
  retake_cooldown_minutes INTEGER NOT NULL DEFAULT 0 CHECK (retake_cooldown_minutes >= 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_test_config_active_skill_default
  ON public.assessment_test_configurations(skill_id)
  WHERE role_id IS NULL AND is_active = true;
CREATE UNIQUE INDEX IF NOT EXISTS idx_test_config_active_skill_role
  ON public.assessment_test_configurations(skill_id, role_id)
  WHERE role_id IS NOT NULL AND is_active = true;

-- 4) AI Generation Jobs
CREATE TABLE IF NOT EXISTS public.ai_generation_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  prompt TEXT NOT NULL,
  target_entity_type TEXT NOT NULL,
  context_filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'generated', 'partially_approved', 'approved', 'rejected', 'failed')),
  model_name TEXT NOT NULL DEFAULT '',
  validation_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_generation_jobs_status_created
  ON public.ai_generation_jobs(status, created_at DESC);

-- 5) AI Review Queue (human-in-the-loop staging; nothing writes directly to production)
CREATE TABLE IF NOT EXISTS public.ai_review_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES public.ai_generation_jobs(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  proposed_payload JSONB NOT NULL,
  duplicate_check JSONB NOT NULL DEFAULT '{}'::jsonb,
  validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  review_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending', 'approved', 'rejected', 'saved', 'failed')),
  reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_notes TEXT NOT NULL DEFAULT '',
  saved_table TEXT,
  saved_record_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_review_queue_job_status
  ON public.ai_review_queue(job_id, review_status);
CREATE INDEX IF NOT EXISTS idx_ai_review_queue_pending
  ON public.ai_review_queue(review_status, created_at DESC);

-- 6) AI Generation Logs
CREATE TABLE IF NOT EXISTS public.ai_generation_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES public.ai_generation_jobs(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  success BOOLEAN NOT NULL DEFAULT true,
  error_code TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_generation_logs_job_created
  ON public.ai_generation_logs(job_id, created_at DESC);

-- 7) Data Import / Export Jobs
CREATE TABLE IF NOT EXISTS public.data_import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  initiated_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  job_type TEXT NOT NULL CHECK (job_type IN ('import', 'export')),
  target_table TEXT NOT NULL,
  file_format TEXT NOT NULL CHECK (file_format IN ('json', 'csv')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  processed_rows INTEGER NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'validated', 'completed', 'failed')),
  validation_report JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_data_import_jobs_created
  ON public.data_import_jobs(created_at DESC);

-- 8) Updated-at Triggers
DO $$
DECLARE
  tbl TEXT;
  trig_name TEXT;
BEGIN
  IF to_regprocedure('public.update_updated_at_column()') IS NOT NULL THEN
    FOREACH tbl IN ARRAY ARRAY[
      'assessment_test_configurations',
      'ai_generation_jobs',
      'ai_review_queue'
    ] LOOP
      trig_name := 'update_' || tbl || '_updated_at';
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = tbl AND t.tgname = trig_name
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column()',
          trig_name, tbl
        );
      END IF;
    END LOOP;
  END IF;
END $$;

-- 9) Strict RLS & Least-Privilege Grants
DO $$
DECLARE
  tbl TEXT;
  pol TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'skill_prerequisites',
    'skill_versions',
    'assessment_test_configurations',
    'ai_generation_jobs',
    'ai_review_queue',
    'ai_generation_logs',
    'data_import_jobs'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', tbl);
    pol := 'Service role manages ' || replace(tbl, '_', ' ');
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL USING (auth.jwt() ->> ''role'' = ''service_role'') WITH CHECK (auth.jwt() ->> ''role'' = ''service_role'')',
        pol, tbl
      );
    END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
