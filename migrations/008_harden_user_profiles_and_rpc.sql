-- ============================================================================
-- DRAFT MIGRATION 008 FOR REVIEW ONLY — DO NOT AUTO-EXECUTE
-- ============================================================================
-- Purpose (Stage 1 — Non-Destructive Hardening & Version Index):
--   1. Revoke public/anon/authenticated EXECUTE on `public.get_user_by_email(TEXT)`
--      (retains the function for now; do NOT drop until external SQL/Edge/cron callers are audited).
--   2. Harden `public.user_profiles` view with `security_invoker = true` (when PostgreSQL >= 15)
--      and restrict direct PostgREST access (`PUBLIC`, `anon`, `authenticated`) to `service_role`.
--   3. Guard & create `UNIQUE INDEX idx_document_versions_entity_unique_ver`
--      on `(entity_type, entity_id, version_number)` without any destructive `DELETE` statements.
--
-- Recommended Application Ordering:
--   1) Run the read-only preflight queries below first in Supabase SQL Editor.
--   2) Apply Migration 008 (this file) once preflight checks pass.
--   3) Apply Migration 009 (atomic soft-delete tombstones, atomic cover letter deletion,
--      and concurrency-safe version creation RPCs) BEFORE deploying P1/P1.1 backend code.
--
-- ============================================================================
-- READ-ONLY PREFLIGHT CHECKS (RUN MANUALLY BEFORE APPLYING 008)
-- ============================================================================
-- 1. Check PostgreSQL server version (150000+ required for view `security_invoker`):
--    SELECT version(), current_setting('server_version_num')::int AS server_version_num;
--
-- 2. Check internal view/function dependencies before locking down `user_profiles` / `get_user_by_email`:
--    SELECT dependent_ns.nspname AS dependent_schema,
--           dependent_view.relname AS dependent_object
--    FROM pg_depend
--    JOIN pg_rewrite ON pg_depend.objid = pg_rewrite.oid
--    JOIN pg_class AS dependent_view ON pg_rewrite.ev_class = dependent_view.oid
--    JOIN pg_namespace dependent_ns ON dependent_ns.oid = dependent_view.relnamespace
--    WHERE pg_depend.refobjid = to_regclass('public.user_profiles');
--
-- 3. Detect duplicate version numbers (must be 0 rows before unique index creation):
--    SELECT entity_type, entity_id, version_number, COUNT(*) AS duplicate_count
--    FROM public.document_versions
--    GROUP BY entity_type, entity_id, version_number
--    HAVING COUNT(*) > 1;
--
-- 4. Detect pre-existing orphaned polymorphic `document_versions` rows (read-only audit; NO delete):
--    SELECT dv.id, dv.user_id, dv.entity_type, dv.entity_id, dv.version_number, dv.created_at
--    FROM public.document_versions dv
--    WHERE (dv.entity_type = 'career_document' AND NOT EXISTS (
--             SELECT 1 FROM public.career_documents cd WHERE cd.id = dv.entity_id
--          ))
--       OR (dv.entity_type = 'cover_letter' AND NOT EXISTS (
--             SELECT 1 FROM public.cover_letters cl WHERE cl.id = dv.entity_id
--          ));
--
-- 5. Optional NON-DESTRUCTIVE manual duplicate renumbering helper (ONLY if Check #3 returns rows):
--    WITH ranked AS (
--      SELECT id,
--             entity_type,
--             entity_id,
--             ROW_NUMBER() OVER (
--               PARTITION BY entity_type, entity_id
--               ORDER BY version_number ASC, created_at ASC, id ASC
--             ) AS next_seq
--      FROM public.document_versions
--    ),
--    affected AS (
--      SELECT DISTINCT entity_type, entity_id
--      FROM public.document_versions
--      GROUP BY entity_type, entity_id, version_number
--      HAVING COUNT(*) > 1
--    )
--    UPDATE public.document_versions dv
--    SET version_number = ranked.next_seq
--    FROM ranked
--    JOIN affected a ON a.entity_type = ranked.entity_type AND a.entity_id = ranked.entity_id
--    WHERE dv.id = ranked.id;
-- ============================================================================

BEGIN;

-- 1. Non-destructive privilege lockdown for `public.get_user_by_email(TEXT)`
--    (Do NOT DROP until all external SQL scripts, cron jobs, and Edge Functions are verified.)
DO $$
BEGIN
  IF to_regprocedure('public.get_user_by_email(text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.get_user_by_email(TEXT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.get_user_by_email(TEXT) TO service_role;
  END IF;
END
$$;

-- 2. Harden `public.user_profiles` view safely (check PostgreSQL >= 15 for security_invoker)
DO $$
DECLARE
  v_pg_num INTEGER := current_setting('server_version_num')::integer;
BEGIN
  IF to_regclass('public.user_profiles') IS NOT NULL THEN
    IF v_pg_num >= 150000 THEN
      ALTER VIEW public.user_profiles SET (security_invoker = true);
    ELSE
      RAISE NOTICE 'PostgreSQL version % < 150000; skipping security_invoker = true on public.user_profiles.', v_pg_num;
    END IF;
    REVOKE ALL ON public.user_profiles FROM PUBLIC, anon, authenticated;
    GRANT SELECT ON public.user_profiles TO service_role;
  END IF;
END
$$;

-- 3. Fail clearly before creating unique index if duplicate version numbers exist
DO $$
DECLARE
  v_dup_groups INTEGER := 0;
BEGIN
  SELECT COUNT(*)
  INTO v_dup_groups
  FROM (
    SELECT 1
    FROM public.document_versions
    GROUP BY entity_type, entity_id, version_number
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_groups > 0 THEN
    RAISE EXCEPTION
      'Cannot create idx_document_versions_entity_unique_ver: found % duplicate (entity_type, entity_id, version_number) group(s). Run preflight query #3 and optional non-destructive renumber step #5 first.',
      v_dup_groups;
  END IF;
END
$$;

-- 4. Enforce sequential version uniqueness per entity (supports DB retry on PG error 23505)
CREATE UNIQUE INDEX IF NOT EXISTS idx_document_versions_entity_unique_ver
  ON public.document_versions (entity_type, entity_id, version_number);

COMMIT;
