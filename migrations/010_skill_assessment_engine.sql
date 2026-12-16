-- ============================================================================
-- Migration 010: Scalable Skill Assessment Engine & First-Resume Gate
-- ============================================================================
-- Prerequisites:
--   Migrations 001 through 009 applied (requires public.users,
--   public.career_profiles, public.resumes, and public.update_updated_at_column()).
--
-- Safe & Idempotent:
--   - Preserves all existing production tables and rows.
--   - Extends public.career_profiles non-destructively with onboarding & gate fields.
--   - Creates normalized tables, constraints, indexes, RLS policies, and
--     transactional RPCs for the Skill Assessment Engine.
--   - Strictly isolates answer keys and scoring logic to service_role / backend.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Extend public.career_profiles with Career Onboarding & First-Resume Gate fields
ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS career_objective TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS primary_target_role TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS education_level TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS experience_level TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS onboarding_completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_resume_unlocked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.career_profiles'::regclass
      AND conname = 'career_profiles_education_level_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_education_level_check
      CHECK (education_level IN (
        '', 'high_school', 'associate', 'bachelor', 'master',
        'doctorate', 'bootcamp', 'self_taught', 'other'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.career_profiles'::regclass
      AND conname = 'career_profiles_experience_level_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_experience_level_check
      CHECK (experience_level IN (
        '', 'student', 'entry', 'mid', 'senior', 'lead'
      ));
  END IF;
END $$;

-- 2) Skill Categories (data-driven taxonomy; supports future additions without code rewrites)
CREATE TABLE IF NOT EXISTS public.skill_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('technical', 'non_technical')),
  description TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_skill_categories_active_order
  ON public.skill_categories(is_active, display_order);

-- 3) Scalable Skill Catalog
CREATE TABLE IF NOT EXISTS public.skill_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  category_id UUID NOT NULL REFERENCES public.skill_categories(id) ON DELETE RESTRICT,
  skill_kind TEXT NOT NULL CHECK (skill_kind IN ('technical', 'non_technical')),
  description TEXT NOT NULL DEFAULT '',
  topics JSONB NOT NULL DEFAULT '[]'::jsonb,
  supported_question_types JSONB NOT NULL DEFAULT '["mcq","multi_select","conceptual","scenario"]'::jsonb,
  supported_difficulties JSONB NOT NULL DEFAULT '["beginner","intermediate","advanced"]'::jsonb,
  default_time_limit_seconds INTEGER NOT NULL DEFAULT 900 CHECK (default_time_limit_seconds >= 0),
  default_question_count INTEGER NOT NULL DEFAULT 8 CHECK (default_question_count >= 1 AND default_question_count <= 50),
  passing_score_percent INTEGER NOT NULL DEFAULT 50 CHECK (passing_score_percent BETWEEN 1 AND 100),
  proficiency_thresholds JSONB NOT NULL DEFAULT '{"foundation":0,"developing":40,"proficient":65,"advanced":85}'::jsonb,
  retake_cooldown_minutes INTEGER NOT NULL DEFAULT 0 CHECK (retake_cooldown_minutes >= 0),
  assessment_version INTEGER NOT NULL DEFAULT 1 CHECK (assessment_version >= 1),
  is_active BOOLEAN NOT NULL DEFAULT true,
  display_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_skill_catalog_category_active
  ON public.skill_catalog(category_id, is_active, display_order);
CREATE INDEX IF NOT EXISTS idx_skill_catalog_kind_active
  ON public.skill_catalog(skill_kind, is_active);

-- 4) Normalized Skill Topics
CREATE TABLE IF NOT EXISTS public.skill_topics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (skill_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_skill_topics_skill_order
  ON public.skill_topics(skill_id, is_active, display_order);

-- 5) Curated Question Bank (Answer keys strictly backend/service_role only)
CREATE TABLE IF NOT EXISTS public.assessment_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  topic_id UUID REFERENCES public.skill_topics(id) ON DELETE SET NULL,
  topic_slug TEXT NOT NULL,
  difficulty TEXT NOT NULL CHECK (difficulty IN ('beginner', 'intermediate', 'advanced')),
  question_type TEXT NOT NULL CHECK (question_type IN ('mcq', 'multi_select', 'conceptual', 'coding', 'debugging', 'scenario')),
  prompt TEXT NOT NULL,
  code_snippet TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer_key JSONB NOT NULL,
  evaluation_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  explanation TEXT NOT NULL DEFAULT '',
  scoring_weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (scoring_weight > 0),
  question_version INTEGER NOT NULL DEFAULT 1 CHECK (question_version >= 1),
  review_status TEXT NOT NULL DEFAULT 'reviewed' CHECK (review_status IN ('draft', 'reviewed', 'retired')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_assessment_questions_topic_id
  ON public.assessment_questions(topic_id) WHERE topic_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assessment_questions_pool
  ON public.assessment_questions(skill_id, difficulty, question_type)
  WHERE is_active = true AND review_status = 'reviewed';

-- 6) Independent Per-User, Per-Skill Assessment Requirements
CREATE TABLE IF NOT EXISTS public.user_skill_requirements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'onboarding' CHECK (source IN ('onboarding', 'catalog', 'profile_sync', 'recommended')),
  is_required BOOLEAN NOT NULL DEFAULT true,
  target_difficulty TEXT NOT NULL DEFAULT 'comprehensive' CHECK (target_difficulty IN ('beginner', 'intermediate', 'advanced', 'comprehensive')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'failed')),
  required_version INTEGER NOT NULL DEFAULT 1 CHECK (required_version >= 1),
  latest_attempt_id UUID,
  best_attempt_id UUID,
  best_score_percent NUMERIC(5,2) CHECK (best_score_percent IS NULL OR (best_score_percent >= 0 AND best_score_percent <= 100)),
  best_proficiency_level TEXT CHECK (best_proficiency_level IS NULL OR best_proficiency_level IN ('Foundation', 'Developing', 'Proficient', 'Advanced')),
  latest_score_percent NUMERIC(5,2) CHECK (latest_score_percent IS NULL OR (latest_score_percent >= 0 AND latest_score_percent <= 100)),
  latest_proficiency_level TEXT CHECK (latest_proficiency_level IS NULL OR latest_proficiency_level IN ('Foundation', 'Developing', 'Proficient', 'Advanced')),
  attempts_count INTEGER NOT NULL DEFAULT 0 CHECK (attempts_count >= 0),
  completed_at TIMESTAMPTZ,
  next_retake_eligible_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, skill_id)
);

CREATE INDEX IF NOT EXISTS idx_user_skill_req_user_status
  ON public.user_skill_requirements(user_id, status, is_required);
CREATE INDEX IF NOT EXISTS idx_user_skill_req_skill_id
  ON public.user_skill_requirements(skill_id);

-- 7) Assessment Attempts (Lifecycle, Progress, Timer, Version Tracking)
CREATE TABLE IF NOT EXISTS public.assessment_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  requirement_id UUID NOT NULL REFERENCES public.user_skill_requirements(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  difficulty_mode TEXT NOT NULL DEFAULT 'comprehensive' CHECK (difficulty_mode IN ('beginner', 'intermediate', 'advanced', 'comprehensive')),
  assessment_version INTEGER NOT NULL DEFAULT 1 CHECK (assessment_version >= 1),
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'submitted', 'expired', 'abandoned')),
  question_count INTEGER NOT NULL CHECK (question_count >= 1),
  current_question_index INTEGER NOT NULL DEFAULT 0 CHECK (current_question_index >= 0),
  time_limit_seconds INTEGER CHECK (time_limit_seconds IS NULL OR time_limit_seconds >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at TIMESTAMPTZ,
  duration_seconds INTEGER CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, skill_id, attempt_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_assessment_attempts_one_active
  ON public.assessment_attempts(user_id, skill_id)
  WHERE status = 'in_progress';
CREATE INDEX IF NOT EXISTS idx_assessment_attempts_user_skill_created
  ON public.assessment_attempts(user_id, skill_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_assessment_attempts_req_id
  ON public.assessment_attempts(requirement_id);
CREATE INDEX IF NOT EXISTS idx_assessment_attempts_skill_id
  ON public.assessment_attempts(skill_id);

-- Wire foreign keys back from user_skill_requirements to assessment_attempts safely
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_skill_requirements'::regclass
      AND conname = 'user_skill_req_latest_attempt_fkey'
  ) THEN
    ALTER TABLE public.user_skill_requirements
      ADD CONSTRAINT user_skill_req_latest_attempt_fkey
      FOREIGN KEY (latest_attempt_id) REFERENCES public.assessment_attempts(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_skill_requirements'::regclass
      AND conname = 'user_skill_req_best_attempt_fkey'
  ) THEN
    ALTER TABLE public.user_skill_requirements
      ADD CONSTRAINT user_skill_req_best_attempt_fkey
      FOREIGN KEY (best_attempt_id) REFERENCES public.assessment_attempts(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_skill_req_latest_attempt
  ON public.user_skill_requirements(latest_attempt_id) WHERE latest_attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_user_skill_req_best_attempt
  ON public.user_skill_requirements(best_attempt_id) WHERE best_attempt_id IS NOT NULL;

-- 8) Attempt Question Assignments (DB-guaranteed non-repeated questions per attempt)
CREATE TABLE IF NOT EXISTS public.assessment_attempt_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
  question_id UUID NOT NULL REFERENCES public.assessment_questions(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  question_order INTEGER NOT NULL CHECK (question_order >= 0),
  question_version INTEGER NOT NULL DEFAULT 1,
  scoring_weight NUMERIC(5,2) NOT NULL DEFAULT 1.00 CHECK (scoring_weight > 0),
  topic_slug TEXT NOT NULL,
  difficulty TEXT NOT NULL CHECK (difficulty IN ('beginner', 'intermediate', 'advanced')),
  question_type TEXT NOT NULL CHECK (question_type IN ('mcq', 'multi_select', 'conceptual', 'coding', 'debugging', 'scenario')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (attempt_id, question_id),
  UNIQUE (attempt_id, question_order)
);

CREATE INDEX IF NOT EXISTS idx_attempt_questions_attempt_order
  ON public.assessment_attempt_questions(attempt_id, question_order);
CREATE INDEX IF NOT EXISTS idx_attempt_questions_user_question
  ON public.assessment_attempt_questions(user_id, question_id);

-- 9) Saved & Evaluated Candidate Responses
CREATE TABLE IF NOT EXISTS public.assessment_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID NOT NULL REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
  attempt_question_id UUID NOT NULL REFERENCES public.assessment_attempt_questions(id) ON DELETE CASCADE,
  question_id UUID NOT NULL REFERENCES public.assessment_questions(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  answer_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_flagged BOOLEAN NOT NULL DEFAULT false,
  time_spent_seconds INTEGER NOT NULL DEFAULT 0 CHECK (time_spent_seconds >= 0),
  is_correct BOOLEAN,
  score_ratio NUMERIC(6,4) CHECK (score_ratio IS NULL OR (score_ratio >= 0 AND score_ratio <= 1)),
  points_earned NUMERIC(7,2) CHECK (points_earned IS NULL OR points_earned >= 0),
  points_possible NUMERIC(7,2) CHECK (points_possible IS NULL OR points_possible > 0),
  evaluation_details JSONB,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (attempt_id, question_id),
  UNIQUE (attempt_id, attempt_question_id)
);

CREATE INDEX IF NOT EXISTS idx_assessment_responses_attempt_user
  ON public.assessment_responses(attempt_id, user_id);
CREATE INDEX IF NOT EXISTS idx_assessment_responses_question_id
  ON public.assessment_responses(question_id);

-- 10) Backend-Calculated Assessment Results (Immutable per attempt)
CREATE TABLE IF NOT EXISTS public.assessment_results (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id UUID UNIQUE NOT NULL REFERENCES public.assessment_attempts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  requirement_id UUID NOT NULL REFERENCES public.user_skill_requirements(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE RESTRICT,
  assessment_version INTEGER NOT NULL DEFAULT 1,
  total_questions INTEGER NOT NULL CHECK (total_questions >= 1),
  answered_questions INTEGER NOT NULL CHECK (answered_questions >= 0),
  correct_questions INTEGER NOT NULL CHECK (correct_questions >= 0),
  raw_points NUMERIC(8,2) NOT NULL CHECK (raw_points >= 0),
  max_points NUMERIC(8,2) NOT NULL CHECK (max_points > 0),
  score_percent NUMERIC(5,2) NOT NULL CHECK (score_percent >= 0 AND score_percent <= 100),
  passed BOOLEAN NOT NULL,
  passing_score_percent INTEGER NOT NULL CHECK (passing_score_percent BETWEEN 1 AND 100),
  proficiency_level TEXT NOT NULL CHECK (proficiency_level IN ('Foundation', 'Developing', 'Proficient', 'Advanced')),
  topic_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,
  difficulty_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,
  question_type_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,
  strengths JSONB NOT NULL DEFAULT '[]'::jsonb,
  improvement_areas JSONB NOT NULL DEFAULT '[]'::jsonb,
  recommendations JSONB NOT NULL DEFAULT '[]'::jsonb,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_assessment_results_user_created
  ON public.assessment_results(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assessment_results_user_skill
  ON public.assessment_results(user_id, skill_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assessment_results_requirement_id
  ON public.assessment_results(requirement_id);

-- 11) updated_at Triggers
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'skill_categories',
    'skill_catalog',
    'skill_topics',
    'assessment_questions',
    'user_skill_requirements',
    'assessment_attempts',
    'assessment_responses'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgname = ('update_' || tbl || '_updated_at')
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column()',
        'update_' || tbl || '_updated_at',
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- 12) Row Level Security & Least-Privilege Table Grants
ALTER TABLE public.skill_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.skill_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.skill_topics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_skill_requirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_attempt_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessment_results ENABLE ROW LEVEL SECURITY;

-- Catalog metadata readable by authenticated users (active items only); all writes service_role only
DROP POLICY IF EXISTS "Service role manages skill categories" ON public.skill_categories;
CREATE POLICY "Service role manages skill categories"
  ON public.skill_categories FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Authenticated users read active skill categories" ON public.skill_categories;
CREATE POLICY "Authenticated users read active skill categories"
  ON public.skill_categories FOR SELECT
  TO authenticated
  USING (is_active = true);

DROP POLICY IF EXISTS "Service role manages skill catalog" ON public.skill_catalog;
CREATE POLICY "Service role manages skill catalog"
  ON public.skill_catalog FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Authenticated users read active skill catalog" ON public.skill_catalog;
CREATE POLICY "Authenticated users read active skill catalog"
  ON public.skill_catalog FOR SELECT
  TO authenticated
  USING (is_active = true);

DROP POLICY IF EXISTS "Service role manages skill topics" ON public.skill_topics;
CREATE POLICY "Service role manages skill topics"
  ON public.skill_topics FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Authenticated users read active skill topics" ON public.skill_topics;
CREATE POLICY "Authenticated users read active skill topics"
  ON public.skill_topics FOR SELECT
  TO authenticated
  USING (is_active = true);

-- Question bank & assessment runtime tables: strictly service_role only (zero direct PostgREST exposure)
DROP POLICY IF EXISTS "Service role manages assessment questions" ON public.assessment_questions;
CREATE POLICY "Service role manages assessment questions"
  ON public.assessment_questions FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages user skill requirements" ON public.user_skill_requirements;
CREATE POLICY "Service role manages user skill requirements"
  ON public.user_skill_requirements FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages assessment attempts" ON public.assessment_attempts;
CREATE POLICY "Service role manages assessment attempts"
  ON public.assessment_attempts FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages attempt questions" ON public.assessment_attempt_questions;
CREATE POLICY "Service role manages attempt questions"
  ON public.assessment_attempt_questions FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages assessment responses" ON public.assessment_responses;
CREATE POLICY "Service role manages assessment responses"
  ON public.assessment_responses FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages assessment results" ON public.assessment_results;
CREATE POLICY "Service role manages assessment results"
  ON public.assessment_results FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

REVOKE ALL ON public.assessment_questions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_skill_requirements FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.assessment_attempts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.assessment_attempt_questions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.assessment_responses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.assessment_results FROM PUBLIC, anon, authenticated;

-- 13) Transactional RPC: Start or Resume Assessment Attempt Atomically
CREATE OR REPLACE FUNCTION public.start_assessment_attempt_atomic(
  p_user_id UUID,
  p_requirement_id UUID,
  p_skill_id UUID,
  p_difficulty_mode TEXT,
  p_assessment_version INTEGER,
  p_time_limit_seconds INTEGER,
  p_cooldown_minutes INTEGER,
  p_question_ids UUID[]
)
RETURNS TABLE (
  attempt_id UUID,
  resumed BOOLEAN,
  conflict_code TEXT,
  retry_after_seconds INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.user_skill_requirements%ROWTYPE;
  v_active public.assessment_attempts%ROWTYPE;
  v_next_num INTEGER;
  v_new_attempt_id UUID;
  v_expires_at TIMESTAMPTZ;
  v_qid UUID;
  v_ord INTEGER := 0;
  v_q RECORD;
BEGIN
  SELECT *
  INTO v_req
  FROM public.user_skill_requirements usr
  WHERE usr.id = p_requirement_id
    AND usr.user_id = p_user_id
    AND usr.skill_id = p_skill_id
  FOR UPDATE;

  IF NOT FOUND THEN
    conflict_code := 'REQUIREMENT_NOT_FOUND';
    resumed := false;
    retry_after_seconds := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Check existing active in-progress attempt
  SELECT *
  INTO v_active
  FROM public.assessment_attempts aa
  WHERE aa.user_id = p_user_id
    AND aa.skill_id = p_skill_id
    AND aa.status = 'in_progress'
  FOR UPDATE;

  IF FOUND THEN
    IF v_active.expires_at IS NULL OR v_active.expires_at > NOW() THEN
      attempt_id := v_active.id;
      resumed := true;
      conflict_code := NULL;
      retry_after_seconds := 0;
      RETURN NEXT;
      RETURN;
    END IF;

    -- Close expired stale attempt cleanly before starting fresh
    UPDATE public.assessment_attempts aa
    SET status = 'expired',
        updated_at = NOW()
    WHERE aa.id = v_active.id;
  END IF;

  -- Enforce retake cooldown if previously submitted
  IF v_req.attempts_count > 0 AND v_req.next_retake_eligible_at IS NOT NULL AND v_req.next_retake_eligible_at > NOW() THEN
    conflict_code := 'RETAKE_COOLDOWN';
    resumed := false;
    retry_after_seconds := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_req.next_retake_eligible_at - NOW())))::INTEGER);
    RETURN NEXT;
    RETURN;
  END IF;

  IF COALESCE(array_length(p_question_ids, 1), 0) = 0 THEN
    conflict_code := 'NO_QUESTIONS_AVAILABLE';
    resumed := false;
    retry_after_seconds := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT COALESCE(MAX(aa.attempt_number), 0) + 1
  INTO v_next_num
  FROM public.assessment_attempts aa
  WHERE aa.user_id = p_user_id
    AND aa.skill_id = p_skill_id;

  IF p_time_limit_seconds IS NOT NULL AND p_time_limit_seconds > 0 THEN
    v_expires_at := NOW() + make_interval(secs => p_time_limit_seconds);
  ELSE
    v_expires_at := NULL;
  END IF;

  v_new_attempt_id := gen_random_uuid();

  INSERT INTO public.assessment_attempts (
    id, user_id, requirement_id, skill_id, attempt_number,
    difficulty_mode, assessment_version, status, question_count,
    current_question_index, time_limit_seconds, started_at, expires_at, last_activity_at
  ) VALUES (
    v_new_attempt_id, p_user_id, p_requirement_id, p_skill_id, v_next_num,
    p_difficulty_mode, p_assessment_version, 'in_progress', array_length(p_question_ids, 1),
    0, p_time_limit_seconds, NOW(), v_expires_at, NOW()
  );

  FOREACH v_qid IN ARRAY p_question_ids LOOP
    SELECT aq.id, aq.question_version, aq.scoring_weight, aq.topic_slug, aq.difficulty, aq.question_type
    INTO v_q
    FROM public.assessment_questions aq
    WHERE aq.id = v_qid
      AND aq.skill_id = p_skill_id
      AND aq.is_active = true
      AND aq.review_status = 'reviewed';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Question % is unavailable or does not belong to skill %', v_qid, p_skill_id;
    END IF;

    INSERT INTO public.assessment_attempt_questions (
      id, attempt_id, question_id, user_id, question_order,
      question_version, scoring_weight, topic_slug, difficulty, question_type
    ) VALUES (
      gen_random_uuid(), v_new_attempt_id, v_q.id, p_user_id, v_ord,
      v_q.question_version, v_q.scoring_weight, v_q.topic_slug, v_q.difficulty, v_q.question_type
    );
    v_ord := v_ord + 1;
  END LOOP;

  UPDATE public.user_skill_requirements usr
  SET status = CASE WHEN usr.status = 'pending' THEN 'in_progress' ELSE usr.status END,
      latest_attempt_id = v_new_attempt_id,
      updated_at = NOW()
  WHERE usr.id = p_requirement_id
    AND usr.user_id = p_user_id;

  attempt_id := v_new_attempt_id;
  resumed := false;
  conflict_code := NULL;
  retry_after_seconds := 0;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.start_assessment_attempt_atomic(UUID, UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER, UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_assessment_attempt_atomic(UUID, UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER, UUID[]) TO service_role;

-- 14) Transactional RPC: Save Draft Answers Atomically
CREATE OR REPLACE FUNCTION public.save_assessment_answers_atomic(
  p_attempt_id UUID,
  p_user_id UUID,
  p_current_question_index INTEGER,
  p_answers JSONB
)
RETURNS TABLE (
  status_code TEXT,
  saved_count INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempt public.assessment_attempts%ROWTYPE;
  v_item JSONB;
  v_qid UUID;
  v_aq_id UUID;
  v_count INTEGER := 0;
BEGIN
  SELECT *
  INTO v_attempt
  FROM public.assessment_attempts aa
  WHERE aa.id = p_attempt_id
    AND aa.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    status_code := 'NOT_FOUND';
    saved_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.status <> 'in_progress' THEN
    status_code := 'ATTEMPT_NOT_IN_PROGRESS';
    saved_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.expires_at IS NOT NULL AND NOW() > v_attempt.expires_at + INTERVAL '15 seconds' THEN
    status_code := 'ATTEMPT_EXPIRED';
    saved_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  IF jsonb_typeof(p_answers) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_answers) LOOP
      v_qid := (v_item->>'questionId')::UUID;

      SELECT aaq.id
      INTO v_aq_id
      FROM public.assessment_attempt_questions aaq
      WHERE aaq.attempt_id = p_attempt_id
        AND aaq.question_id = v_qid
        AND aaq.user_id = p_user_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Question % does not belong to attempt %', v_qid, p_attempt_id;
      END IF;

      INSERT INTO public.assessment_responses (
        id, attempt_id, attempt_question_id, question_id, user_id,
        answer_payload, is_flagged, time_spent_seconds, saved_at, updated_at
      ) VALUES (
        gen_random_uuid(),
        p_attempt_id,
        v_aq_id,
        v_qid,
        p_user_id,
        COALESCE(v_item->'answerPayload', '{}'::jsonb),
        COALESCE((v_item->>'isFlagged')::BOOLEAN, false),
        GREATEST(0, COALESCE((v_item->>'timeSpentSeconds')::INTEGER, 0)),
        NOW(),
        NOW()
      )
      ON CONFLICT (attempt_id, question_id) DO UPDATE
      SET answer_payload = EXCLUDED.answer_payload,
          is_flagged = EXCLUDED.is_flagged,
          time_spent_seconds = GREATEST(assessment_responses.time_spent_seconds, EXCLUDED.time_spent_seconds),
          saved_at = NOW(),
          updated_at = NOW();

      v_count := v_count + 1;
    END LOOP;
  END IF;

  UPDATE public.assessment_attempts aa
  SET current_question_index = LEAST(GREATEST(0, COALESCE(p_current_question_index, aa.current_question_index)), GREATEST(0, aa.question_count - 1)),
      last_activity_at = NOW(),
      updated_at = NOW()
  WHERE aa.id = p_attempt_id
    AND aa.user_id = p_user_id;

  status_code := 'SAVED';
  saved_count := v_count;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.save_assessment_answers_atomic(UUID, UUID, INTEGER, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_assessment_answers_atomic(UUID, UUID, INTEGER, JSONB) TO service_role;

-- 15) Transactional RPC: Submit & Persist Server-Scored Result Atomically
CREATE OR REPLACE FUNCTION public.submit_assessment_attempt_atomic(
  p_attempt_id UUID,
  p_user_id UUID,
  p_evaluated_responses JSONB,
  p_result JSONB,
  p_cooldown_minutes INTEGER
)
RETURNS TABLE (
  status_code TEXT,
  result_id UUID,
  gate_unlocked BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempt public.assessment_attempts%ROWTYPE;
  v_req public.user_skill_requirements%ROWTYPE;
  v_existing_result_id UUID;
  v_item JSONB;
  v_qid UUID;
  v_aq_id UUID;
  v_new_result_id UUID;
  v_score_percent NUMERIC(5,2);
  v_passed BOOLEAN;
  v_proficiency TEXT;
  v_duration INTEGER;
  v_required_total INTEGER;
  v_required_completed INTEGER;
  v_unlocked BOOLEAN := false;
BEGIN
  SELECT *
  INTO v_attempt
  FROM public.assessment_attempts aa
  WHERE aa.id = p_attempt_id
    AND aa.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    status_code := 'NOT_FOUND';
    result_id := NULL;
    gate_unlocked := false;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.status = 'submitted' THEN
    SELECT ar.id INTO v_existing_result_id
    FROM public.assessment_results ar
    WHERE ar.attempt_id = p_attempt_id AND ar.user_id = p_user_id;

    status_code := 'ALREADY_SUBMITTED';
    result_id := v_existing_result_id;
    gate_unlocked := false;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.status = 'abandoned' THEN
    status_code := 'ATTEMPT_ABANDONED';
    result_id := NULL;
    gate_unlocked := false;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT *
  INTO v_req
  FROM public.user_skill_requirements usr
  WHERE usr.id = v_attempt.requirement_id
    AND usr.user_id = p_user_id
  FOR UPDATE;

  -- Persist graded responses for every question in attempt
  IF jsonb_typeof(p_evaluated_responses) = 'array' THEN
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_evaluated_responses) LOOP
      v_qid := (v_item->>'questionId')::UUID;

      SELECT aaq.id INTO v_aq_id
      FROM public.assessment_attempt_questions aaq
      WHERE aaq.attempt_id = p_attempt_id
        AND aaq.question_id = v_qid
        AND aaq.user_id = p_user_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Question % does not belong to attempt %', v_qid, p_attempt_id;
      END IF;

      INSERT INTO public.assessment_responses (
        id, attempt_id, attempt_question_id, question_id, user_id,
        answer_payload, is_flagged, time_spent_seconds,
        is_correct, score_ratio, points_earned, points_possible, evaluation_details,
        saved_at, updated_at
      ) VALUES (
        gen_random_uuid(),
        p_attempt_id,
        v_aq_id,
        v_qid,
        p_user_id,
        COALESCE(v_item->'answerPayload', '{}'::jsonb),
        COALESCE((v_item->>'isFlagged')::BOOLEAN, false),
        GREATEST(0, COALESCE((v_item->>'timeSpentSeconds')::INTEGER, 0)),
        COALESCE((v_item->>'isCorrect')::BOOLEAN, false),
        COALESCE((v_item->>'scoreRatio')::NUMERIC, 0),
        COALESCE((v_item->>'pointsEarned')::NUMERIC, 0),
        GREATEST(0.01, COALESCE((v_item->>'pointsPossible')::NUMERIC, 1)),
        COALESCE(v_item->'evaluationDetails', '{}'::jsonb),
        NOW(),
        NOW()
      )
      ON CONFLICT (attempt_id, question_id) DO UPDATE
      SET answer_payload = EXCLUDED.answer_payload,
          is_flagged = EXCLUDED.is_flagged,
          time_spent_seconds = GREATEST(assessment_responses.time_spent_seconds, EXCLUDED.time_spent_seconds),
          is_correct = EXCLUDED.is_correct,
          score_ratio = EXCLUDED.score_ratio,
          points_earned = EXCLUDED.points_earned,
          points_possible = EXCLUDED.points_possible,
          evaluation_details = EXCLUDED.evaluation_details,
          updated_at = NOW();
    END LOOP;
  END IF;

  v_duration := GREATEST(0, COALESCE((p_result->>'durationSeconds')::INTEGER, EXTRACT(EPOCH FROM (NOW() - v_attempt.started_at))::INTEGER));
  v_score_percent := (p_result->>'scorePercent')::NUMERIC;
  v_passed := (p_result->>'passed')::BOOLEAN;
  v_proficiency := p_result->>'proficiencyLevel';

  UPDATE public.assessment_attempts aa
  SET status = 'submitted',
      submitted_at = NOW(),
      duration_seconds = v_duration,
      last_activity_at = NOW(),
      updated_at = NOW()
  WHERE aa.id = p_attempt_id
    AND aa.user_id = p_user_id;

  v_new_result_id := gen_random_uuid();

  INSERT INTO public.assessment_results (
    id, attempt_id, user_id, requirement_id, skill_id, assessment_version,
    total_questions, answered_questions, correct_questions,
    raw_points, max_points, score_percent, passed, passing_score_percent,
    proficiency_level, topic_breakdown, difficulty_breakdown, question_type_breakdown,
    strengths, improvement_areas, recommendations, duration_seconds
  ) VALUES (
    v_new_result_id,
    p_attempt_id,
    p_user_id,
    v_attempt.requirement_id,
    v_attempt.skill_id,
    v_attempt.assessment_version,
    (p_result->>'totalQuestions')::INTEGER,
    (p_result->>'answeredQuestions')::INTEGER,
    (p_result->>'correctQuestions')::INTEGER,
    (p_result->>'rawPoints')::NUMERIC,
    (p_result->>'maxPoints')::NUMERIC,
    v_score_percent,
    v_passed,
    (p_result->>'passingScorePercent')::INTEGER,
    v_proficiency,
    COALESCE(p_result->'topicBreakdown', '[]'::jsonb),
    COALESCE(p_result->'difficultyBreakdown', '[]'::jsonb),
    COALESCE(p_result->'questionTypeBreakdown', '[]'::jsonb),
    COALESCE(p_result->'strengths', '[]'::jsonb),
    COALESCE(p_result->'improvementAreas', '[]'::jsonb),
    COALESCE(p_result->'recommendations', '[]'::jsonb),
    v_duration
  );

  UPDATE public.user_skill_requirements usr
  SET attempts_count = usr.attempts_count + 1,
      latest_attempt_id = p_attempt_id,
      latest_score_percent = v_score_percent,
      latest_proficiency_level = v_proficiency,
      best_attempt_id = CASE
        WHEN usr.best_score_percent IS NULL OR v_score_percent >= usr.best_score_percent THEN p_attempt_id
        ELSE usr.best_attempt_id
      END,
      best_score_percent = CASE
        WHEN usr.best_score_percent IS NULL OR v_score_percent >= usr.best_score_percent THEN v_score_percent
        ELSE usr.best_score_percent
      END,
      best_proficiency_level = CASE
        WHEN usr.best_score_percent IS NULL OR v_score_percent >= usr.best_score_percent THEN v_proficiency
        ELSE usr.best_proficiency_level
      END,
      status = CASE
        WHEN usr.status = 'completed' OR v_passed THEN 'completed'
        ELSE 'failed'
      END,
      completed_at = COALESCE(usr.completed_at, CASE WHEN v_passed THEN NOW() ELSE NULL END),
      next_retake_eligible_at = CASE
        WHEN COALESCE(p_cooldown_minutes, 0) > 0 THEN NOW() + make_interval(mins => p_cooldown_minutes)
        ELSE NULL
      END,
      updated_at = NOW()
  WHERE usr.id = v_req.id
    AND usr.user_id = p_user_id;

  SELECT
    COUNT(*) FILTER (WHERE usr.is_required = true),
    COUNT(*) FILTER (WHERE usr.is_required = true AND usr.status = 'completed')
  INTO v_required_total, v_required_completed
  FROM public.user_skill_requirements usr
  WHERE usr.user_id = p_user_id;

  IF v_required_total > 0 AND v_required_completed = v_required_total THEN
    v_unlocked := true;
    UPDATE public.career_profiles cp
    SET first_resume_unlocked_at = COALESCE(cp.first_resume_unlocked_at, NOW()),
        updated_at = NOW()
    WHERE cp.user_id = p_user_id
      AND cp.onboarding_completed_at IS NOT NULL;
  END IF;

  status_code := 'SUBMITTED';
  result_id := v_new_result_id;
  gate_unlocked := v_unlocked;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_assessment_attempt_atomic(UUID, UUID, JSONB, JSONB, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_assessment_attempt_atomic(UUID, UUID, JSONB, JSONB, INTEGER) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
