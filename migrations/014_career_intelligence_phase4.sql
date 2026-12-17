-- ============================================================================
-- Migration 014: Career Intelligence System Extensions (Phase 4)
-- ============================================================================
-- Prerequisites:
--   Migrations 001 through 013 applied.
--
-- Safe & Idempotent:
--   - Additive only; never drops tables or deletes existing user/assessment rows.
--   - Extends career_profiles for optional/skippable discovery & preferences.
--   - Extends skill_categories, skill_catalog, and assessment_questions for
--     General Readiness tracks, learning packets, and sourced/expiring facts.
--   - Extends user_skill_requirements for non-destructive archiving/restoring.
--   - Extends assessment_attempt_questions for option shuffling & immutable
--     question snapshots so historical reports never drift.
--   - Adds user_skill_difficulty_progress, user_custom_skills, and
--     user_learning_activities with strict RLS & service_role isolation.
--   - Adds v2 atomic start/submit RPCs without overloading v1 signatures.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Optional / Skippable Career Discovery fields on public.career_profiles
ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS career_interests JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS discovery_status TEXT NOT NULL DEFAULT 'not_started',
  ADD COLUMN IF NOT EXISTS onboarding_skipped_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS preferred_difficulty TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'career_profiles'
      AND con.conname = 'career_profiles_discovery_status_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_discovery_status_check
      CHECK (discovery_status IN ('not_started', 'in_progress', 'skipped', 'completed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'career_profiles'
      AND con.conname = 'career_profiles_preferred_difficulty_check'
  ) THEN
    ALTER TABLE public.career_profiles
      ADD CONSTRAINT career_profiles_preferred_difficulty_check
      CHECK (preferred_difficulty IN ('', 'beginner', 'intermediate', 'advanced', 'comprehensive'));
  END IF;
END $$;

-- Preserve existing completed onboarding states cleanly
UPDATE public.career_profiles
SET discovery_status = 'completed'
WHERE onboarding_completed_at IS NOT NULL
  AND discovery_status = 'not_started';

-- 2) Track metadata on skill_categories and skill_catalog ('skill' vs 'general')
ALTER TABLE public.skill_categories
  ADD COLUMN IF NOT EXISTS track TEXT NOT NULL DEFAULT 'skill';

ALTER TABLE public.skill_catalog
  ADD COLUMN IF NOT EXISTS track TEXT NOT NULL DEFAULT 'skill';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'skill_categories'
      AND con.conname = 'skill_categories_track_check'
  ) THEN
    ALTER TABLE public.skill_categories
      ADD CONSTRAINT skill_categories_track_check
      CHECK (track IN ('skill', 'general'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'skill_catalog'
      AND con.conname = 'skill_catalog_track_check'
  ) THEN
    ALTER TABLE public.skill_catalog
      ADD CONSTRAINT skill_catalog_track_check
      CHECK (track IN ('skill', 'general'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_skill_catalog_track_active
  ON public.skill_catalog(track, is_active, display_order);

-- 3) Learning Packets, Time-Sensitive Source Metadata & Quality Fields on assessment_questions
ALTER TABLE public.assessment_questions
  ADD COLUMN IF NOT EXISTS track TEXT NOT NULL DEFAULT 'skill',
  ADD COLUMN IF NOT EXISTS distractor_rationales JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS concept_summary TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS common_mistakes JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS practical_example TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS practice_question JSONB,
  ADD COLUMN IF NOT EXISTS learning_resources JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS source_title TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS published_at DATE,
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS is_time_sensitive BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS content_hash TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class cls ON cls.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND cls.relname = 'assessment_questions'
      AND con.conname = 'assessment_questions_track_check'
  ) THEN
    ALTER TABLE public.assessment_questions
      ADD CONSTRAINT assessment_questions_track_check
      CHECK (track IN ('skill', 'general'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_assessment_questions_pool_valid
  ON public.assessment_questions(skill_id, difficulty, is_active, review_status, expires_at);

-- 4) Non-destructive archive/restore support on user_skill_requirements
ALTER TABLE public.user_skill_requirements
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_user_skill_req_user_active
  ON public.user_skill_requirements(user_id, is_archived, status);

-- 5) Option order & immutable question snapshot on assessment_attempt_questions
ALTER TABLE public.assessment_attempt_questions
  ADD COLUMN IF NOT EXISTS option_order JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS question_snapshot JSONB;

CREATE INDEX IF NOT EXISTS idx_attempt_questions_user_created
  ON public.assessment_attempt_questions(user_id, question_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_assessment_responses_user_question_correct
  ON public.assessment_responses(user_id, question_id, is_correct, updated_at DESC);

-- 6) Independent Per-Difficulty Progress Tracking Table
CREATE TABLE IF NOT EXISTS public.user_skill_difficulty_progress (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  difficulty_mode TEXT NOT NULL CHECK (difficulty_mode IN ('beginner', 'intermediate', 'advanced', 'comprehensive')),
  attempts_count INTEGER NOT NULL DEFAULT 0 CHECK (attempts_count >= 0),
  best_attempt_id UUID REFERENCES public.assessment_attempts(id) ON DELETE SET NULL,
  latest_attempt_id UUID REFERENCES public.assessment_attempts(id) ON DELETE SET NULL,
  best_score_percent NUMERIC(5,2) CHECK (best_score_percent IS NULL OR (best_score_percent >= 0 AND best_score_percent <= 100)),
  latest_score_percent NUMERIC(5,2) CHECK (latest_score_percent IS NULL OR (latest_score_percent >= 0 AND latest_score_percent <= 100)),
  best_proficiency_level TEXT CHECK (best_proficiency_level IS NULL OR best_proficiency_level IN ('Foundation', 'Developing', 'Proficient', 'Advanced')),
  latest_proficiency_level TEXT CHECK (latest_proficiency_level IS NULL OR latest_proficiency_level IN ('Foundation', 'Developing', 'Proficient', 'Advanced')),
  passed BOOLEAN NOT NULL DEFAULT false,
  passed_at TIMESTAMPTZ,
  last_attempted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, skill_id, difficulty_mode)
);

CREATE INDEX IF NOT EXISTS idx_user_skill_diff_progress_user
  ON public.user_skill_difficulty_progress(user_id, skill_id);

-- Backfill per-difficulty progress safely from historical submitted attempts
INSERT INTO public.user_skill_difficulty_progress (
  id, user_id, skill_id, difficulty_mode, attempts_count,
  best_attempt_id, latest_attempt_id, best_score_percent, latest_score_percent,
  best_proficiency_level, latest_proficiency_level, passed, passed_at, last_attempted_at
)
SELECT
  gen_random_uuid(),
  agg.user_id,
  agg.skill_id,
  agg.difficulty_mode,
  agg.attempts_count,
  best_row.attempt_id,
  latest_row.attempt_id,
  best_row.score_percent,
  latest_row.score_percent,
  best_row.proficiency_level,
  latest_row.proficiency_level,
  agg.any_passed,
  agg.first_passed_at,
  agg.last_attempted_at
FROM (
  SELECT
    aa.user_id,
    aa.skill_id,
    aa.difficulty_mode,
    COUNT(*)::INTEGER AS attempts_count,
    BOOL_OR(ar.passed) AS any_passed,
    MIN(ar.created_at) FILTER (WHERE ar.passed = true) AS first_passed_at,
    MAX(COALESCE(aa.submitted_at, ar.created_at)) AS last_attempted_at
  FROM public.assessment_attempts aa
  JOIN public.assessment_results ar ON ar.attempt_id = aa.id
  WHERE aa.status = 'submitted'
  GROUP BY aa.user_id, aa.skill_id, aa.difficulty_mode
) agg
LEFT JOIN LATERAL (
  SELECT aa2.id AS attempt_id, ar2.score_percent, ar2.proficiency_level
  FROM public.assessment_attempts aa2
  JOIN public.assessment_results ar2 ON ar2.attempt_id = aa2.id
  WHERE aa2.user_id = agg.user_id
    AND aa2.skill_id = agg.skill_id
    AND aa2.difficulty_mode = agg.difficulty_mode
    AND aa2.status = 'submitted'
  ORDER BY ar2.score_percent DESC, ar2.created_at DESC
  LIMIT 1
) best_row ON true
LEFT JOIN LATERAL (
  SELECT aa3.id AS attempt_id, ar3.score_percent, ar3.proficiency_level
  FROM public.assessment_attempts aa3
  JOIN public.assessment_results ar3 ON ar3.attempt_id = aa3.id
  WHERE aa3.user_id = agg.user_id
    AND aa3.skill_id = agg.skill_id
    AND aa3.difficulty_mode = agg.difficulty_mode
    AND aa3.status = 'submitted'
  ORDER BY COALESCE(aa3.submitted_at, ar3.created_at) DESC
  LIMIT 1
) latest_row ON true
ON CONFLICT (user_id, skill_id, difficulty_mode) DO NOTHING;

-- 7) Custom User Skills (Explicitly Self-Reported when no validated catalog assessment exists)
CREATE TABLE IF NOT EXISTS public.user_custom_skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Domain / Custom',
  self_level TEXT NOT NULL DEFAULT '' CHECK (self_level IN ('', 'beginner', 'intermediate', 'advanced', 'expert')),
  years_of_experience NUMERIC(4,1) CHECK (years_of_experience IS NULL OR (years_of_experience >= 0 AND years_of_experience <= 60)),
  notes TEXT NOT NULL DEFAULT '',
  is_archived BOOLEAN NOT NULL DEFAULT false,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, normalized_key)
);

CREATE INDEX IF NOT EXISTS idx_user_custom_skills_user_active
  ON public.user_custom_skills(user_id, is_archived, created_at DESC);

-- 8) Learning Roadmap Activity Progress Table
CREATE TABLE IF NOT EXISTS public.user_learning_activities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  activity_key TEXT NOT NULL,
  skill_id UUID REFERENCES public.skill_catalog(id) ON DELETE SET NULL,
  topic_slug TEXT NOT NULL DEFAULT '',
  activity_type TEXT NOT NULL CHECK (activity_type IN (
    'topic_review', 'practice_exercise', 'project_suggestion', 'interview_prep', 'resource', 'milestone'
  )),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed')),
  notes TEXT NOT NULL DEFAULT '',
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, activity_key)
);

CREATE INDEX IF NOT EXISTS idx_user_learning_activities_user_status
  ON public.user_learning_activities(user_id, status, updated_at DESC);

-- 9) updated_at triggers for new tables
DO $$
DECLARE
  tbl TEXT;
  trig_name TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'user_skill_difficulty_progress',
    'user_custom_skills',
    'user_learning_activities'
  ] LOOP
    trig_name := 'update_' || tbl || '_updated_at';
    IF NOT EXISTS (
      SELECT 1
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = tbl
        AND t.tgname = trig_name
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column()',
        trig_name,
        tbl
      );
    END IF;
  END LOOP;
END $$;

-- 10) RLS & Least-Privilege Table Grants on new tables
ALTER TABLE public.user_skill_difficulty_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_custom_skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_learning_activities ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages difficulty progress" ON public.user_skill_difficulty_progress;
CREATE POLICY "Service role manages difficulty progress"
  ON public.user_skill_difficulty_progress FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages custom skills" ON public.user_custom_skills;
CREATE POLICY "Service role manages custom skills"
  ON public.user_custom_skills FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages learning activities" ON public.user_learning_activities;
CREATE POLICY "Service role manages learning activities"
  ON public.user_learning_activities FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

REVOKE ALL ON public.user_skill_difficulty_progress FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_custom_skills FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_learning_activities FROM PUBLIC, anon, authenticated;

-- 11) Transactional v2 Start Attempt RPC (stores shuffled option_order & immutable question_snapshot, filters expired questions)
CREATE OR REPLACE FUNCTION public.start_assessment_attempt_v2_atomic(
  p_user_id UUID,
  p_requirement_id UUID,
  p_skill_id UUID,
  p_difficulty_mode TEXT,
  p_assessment_version INTEGER,
  p_time_limit_seconds INTEGER,
  p_cooldown_minutes INTEGER,
  p_question_items JSONB,
  p_metadata JSONB DEFAULT '{}'::jsonb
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
  v_item JSONB;
  v_qid UUID;
  v_ord INTEGER := 0;
  v_q RECORD;
  v_total_items INTEGER := 0;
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

  -- Check existing active in-progress attempt (including 15-second submission grace window)
  SELECT *
  INTO v_active
  FROM public.assessment_attempts aa
  WHERE aa.user_id = p_user_id
    AND aa.skill_id = p_skill_id
    AND aa.status = 'in_progress'
  FOR UPDATE;

  IF FOUND THEN
    IF COALESCE(p_metadata->>'abandonActive', 'false') = 'true' THEN
      UPDATE public.assessment_attempts aa
      SET status = 'abandoned', updated_at = NOW()
      WHERE aa.id = v_active.id;
    ELSIF v_active.expires_at IS NULL OR v_active.expires_at > (NOW() - INTERVAL '15 seconds') THEN
      attempt_id := v_active.id;
      resumed := true;
      conflict_code := NULL;
      retry_after_seconds := 0;
      RETURN NEXT;
      RETURN;
    END IF;

    UPDATE public.assessment_attempts aa
    SET status = 'expired',
        updated_at = NOW()
    WHERE aa.id = v_active.id;
  END IF;

  IF v_req.attempts_count > 0 AND v_req.next_retake_eligible_at IS NOT NULL AND v_req.next_retake_eligible_at > NOW() THEN
    conflict_code := 'RETAKE_COOLDOWN';
    resumed := false;
    retry_after_seconds := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_req.next_retake_eligible_at - NOW())))::INTEGER);
    RETURN NEXT;
    RETURN;
  END IF;

  IF jsonb_typeof(p_question_items) <> 'array' OR jsonb_array_length(p_question_items) = 0 THEN
    conflict_code := 'NO_QUESTIONS_AVAILABLE';
    resumed := false;
    retry_after_seconds := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  v_total_items := jsonb_array_length(p_question_items);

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
    current_question_index, time_limit_seconds, started_at, expires_at,
    last_activity_at, metadata
  ) VALUES (
    v_new_attempt_id, p_user_id, p_requirement_id, p_skill_id, v_next_num,
    p_difficulty_mode, p_assessment_version, 'in_progress', v_total_items,
    0, p_time_limit_seconds, NOW(), v_expires_at,
    NOW(), COALESCE(p_metadata, '{}'::jsonb)
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_question_items) LOOP
    v_qid := (v_item->>'questionId')::UUID;

    SELECT aq.id, aq.question_version, aq.scoring_weight, aq.topic_slug, aq.difficulty, aq.question_type
    INTO v_q
    FROM public.assessment_questions aq
    WHERE aq.id = v_qid
      AND aq.skill_id = p_skill_id
      AND aq.is_active = true
      AND aq.review_status = 'reviewed'
      AND (aq.expires_at IS NULL OR aq.expires_at > NOW());

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Question % is unavailable, expired, or does not belong to skill %', v_qid, p_skill_id;
    END IF;

    INSERT INTO public.assessment_attempt_questions (
      id, attempt_id, question_id, user_id, question_order,
      question_version, scoring_weight, topic_slug, difficulty, question_type,
      option_order, question_snapshot
    ) VALUES (
      gen_random_uuid(), v_new_attempt_id, v_q.id, p_user_id, v_ord,
      v_q.question_version, v_q.scoring_weight, v_q.topic_slug, v_q.difficulty, v_q.question_type,
      COALESCE(v_item->'optionOrder', '[]'::jsonb),
      v_item->'questionSnapshot'
    );
    v_ord := v_ord + 1;
  END LOOP;

  UPDATE public.user_skill_requirements usr
  SET status = CASE WHEN usr.status = 'pending' THEN 'in_progress' ELSE usr.status END,
      latest_attempt_id = v_new_attempt_id,
      is_archived = false,
      archived_at = NULL,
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

REVOKE ALL ON FUNCTION public.start_assessment_attempt_v2_atomic(UUID, UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_assessment_attempt_v2_atomic(UUID, UUID, UUID, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB) TO service_role;

-- 12) Transactional v2 Submit Attempt RPC (updates both overall requirement and per-difficulty progress)
CREATE OR REPLACE FUNCTION public.submit_assessment_attempt_v2_atomic(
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
    gate_unlocked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.status = 'submitted' THEN
    SELECT ar.id INTO v_existing_result_id
    FROM public.assessment_results ar
    WHERE ar.attempt_id = p_attempt_id AND ar.user_id = p_user_id;

    status_code := 'ALREADY_SUBMITTED';
    result_id := v_existing_result_id;
    gate_unlocked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.status = 'abandoned' THEN
    status_code := 'ATTEMPT_ABANDONED';
    result_id := NULL;
    gate_unlocked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT *
  INTO v_req
  FROM public.user_skill_requirements usr
  WHERE usr.id = v_attempt.requirement_id
    AND usr.user_id = p_user_id
  FOR UPDATE;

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

  -- Upsert independent per-difficulty progress (Beginner never implies Advanced)
  INSERT INTO public.user_skill_difficulty_progress (
    id, user_id, skill_id, difficulty_mode, attempts_count,
    best_attempt_id, latest_attempt_id, best_score_percent, latest_score_percent,
    best_proficiency_level, latest_proficiency_level, passed, passed_at, last_attempted_at
  ) VALUES (
    gen_random_uuid(), p_user_id, v_attempt.skill_id, v_attempt.difficulty_mode, 1,
    p_attempt_id, p_attempt_id, v_score_percent, v_score_percent,
    v_proficiency, v_proficiency, v_passed,
    CASE WHEN v_passed THEN NOW() ELSE NULL END,
    NOW()
  )
  ON CONFLICT (user_id, skill_id, difficulty_mode) DO UPDATE
  SET attempts_count = user_skill_difficulty_progress.attempts_count + 1,
      latest_attempt_id = p_attempt_id,
      latest_score_percent = v_score_percent,
      latest_proficiency_level = v_proficiency,
      best_attempt_id = CASE
        WHEN user_skill_difficulty_progress.best_score_percent IS NULL
          OR v_score_percent >= user_skill_difficulty_progress.best_score_percent
        THEN p_attempt_id
        ELSE user_skill_difficulty_progress.best_attempt_id
      END,
      best_score_percent = CASE
        WHEN user_skill_difficulty_progress.best_score_percent IS NULL
          OR v_score_percent >= user_skill_difficulty_progress.best_score_percent
        THEN v_score_percent
        ELSE user_skill_difficulty_progress.best_score_percent
      END,
      best_proficiency_level = CASE
        WHEN user_skill_difficulty_progress.best_score_percent IS NULL
          OR v_score_percent >= user_skill_difficulty_progress.best_score_percent
        THEN v_proficiency
        ELSE user_skill_difficulty_progress.best_proficiency_level
      END,
      passed = user_skill_difficulty_progress.passed OR v_passed,
      passed_at = COALESCE(user_skill_difficulty_progress.passed_at, CASE WHEN v_passed THEN NOW() ELSE NULL END),
      last_attempted_at = NOW(),
      updated_at = NOW();

  status_code := 'SUBMITTED';
  result_id := v_new_result_id;
  gate_unlocked := true;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_assessment_attempt_v2_atomic(UUID, UUID, JSONB, JSONB, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_assessment_attempt_v2_atomic(UUID, UUID, JSONB, JSONB, INTEGER) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
