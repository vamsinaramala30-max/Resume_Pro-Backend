-- ============================================================================
-- Migration 012: Production Audit Hardening
-- ============================================================================
-- Safe & idempotent: preserves all existing tables, rows, and policies.
-- Run in Supabase SQL Editor after migrations 001..011.
--
-- Hardening included:
--   1. Deduplicate any legacy duplicate (resume_id, version_number) rows and
--      enforce a unique index on public.resume_versions(resume_id, version_number).
--   2. Attach missing updated_at BEFORE UPDATE triggers to Phase 4/5 tables:
--      cover_letters, document_folders, career_documents, job_applications,
--      and interviews.
--   3. Align public.start_assessment_attempt_atomic() with the 15-second expiry
--      grace window used by save_assessment_answers_atomic() and API routes.
-- ============================================================================

-- 1) Resume version number uniqueness (preserves existing data by renumbering duplicates first)
DO $$
BEGIN
  WITH ranked AS (
    SELECT
      id,
      resume_id,
      version_number,
      ROW_NUMBER() OVER (PARTITION BY resume_id ORDER BY version_number ASC, created_at ASC, id ASC) AS seq_num
    FROM public.resume_versions
  )
  UPDATE public.resume_versions rv
  SET version_number = ranked.seq_num
  FROM ranked
  WHERE rv.id = ranked.id
    AND rv.version_number <> ranked.seq_num;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_resume_versions_unique_number
  ON public.resume_versions(resume_id, version_number);

-- 2) Ensure update_updated_at_column() triggers exist on Phase 4 & Phase 5 tables
DO $$
DECLARE
  tbl TEXT;
  trig_name TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'cover_letters',
    'document_folders',
    'career_documents',
    'job_applications',
    'interviews'
  ] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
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
    END IF;
  END LOOP;
END $$;

-- 3) Update start_assessment_attempt_atomic() to honor the 15-second expiry grace window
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

  -- Check existing active in-progress attempt (including 15-second submission grace window)
  SELECT *
  INTO v_active
  FROM public.assessment_attempts aa
  WHERE aa.user_id = p_user_id
    AND aa.skill_id = p_skill_id
    AND aa.status = 'in_progress'
  FOR UPDATE;

  IF FOUND THEN
    IF v_active.expires_at IS NULL OR v_active.expires_at > (NOW() - INTERVAL '15 seconds') THEN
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
