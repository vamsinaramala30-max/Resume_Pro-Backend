-- ============================================================================
-- SAFE PRE-FLIGHT VERIFICATION SCRIPT FOR SUPABASE (READ-ONLY)
-- Safe to run even when migrations 001..020 are partially or completely unapplied.
-- Never fails on missing tables/columns and makes ZERO modifications.
-- ============================================================================

-- 1) Existing vs Missing Core & Admin Tables (001..020)
WITH expected_tables(tbl, migration_ref) AS (
  VALUES
    ('users', '001'),
    ('resumes', '001'),
    ('payments', '001'),
    ('subscribers', '001'),
    ('email_verification_tokens', '002'),
    ('password_reset_tokens', '002'),
    ('resume_versions', '004'),
    ('ai_usage_logs', '004'),
    ('cover_letters', '005'),
    ('document_folders', '006'),
    ('career_documents', '006'),
    ('document_versions', '006'),
    ('career_profiles', '006'),
    ('job_applications', '006'),
    ('interviews', '006'),
    ('career_activities', '006'),
    ('skill_categories', '010'),
    ('skill_catalog', '010'),
    ('skill_topics', '010'),
    ('assessment_questions', '010'),
    ('user_skill_requirements', '010'),
    ('assessment_attempts', '010'),
    ('assessment_attempt_questions', '010'),
    ('assessment_responses', '010'),
    ('assessment_results', '010'),
    ('payment_webhook_events', '013'),
    ('security_audit_logs', '013'),
    ('payment_refunds', '016'),
    ('professional_domains', '017'),
    ('professional_roles', '017'),
    ('role_skill_mappings', '017'),
    ('admin_roles', '019'),
    ('admin_permissions', '019'),
    ('admin_role_permissions', '019'),
    ('admin_profiles', '019'),
    ('data_change_history', '019'),
    ('security_events', '019'),
    ('skill_prerequisites', '020'),
    ('skill_versions', '020'),
    ('assessment_test_configurations', '020'),
    ('ai_generation_jobs', '020'),
    ('ai_review_queue', '020'),
    ('ai_generation_logs', '020'),
    ('data_import_jobs', '020')
)
SELECT
  e.migration_ref,
  e.tbl AS table_name,
  (t.tablename IS NOT NULL) AS exists_in_db,
  COALESCE(t.rowsecurity, false) AS rls_enabled
FROM expected_tables e
LEFT JOIN pg_tables t
  ON t.schemaname = 'public' AND t.tablename = e.tbl
ORDER BY e.migration_ref, e.tbl;

-- 2) Existing vs Missing Key Columns (010, 013, 016, 017)
WITH expected_columns(tbl, col, migration_ref) AS (
  VALUES
    ('career_profiles', 'career_objective', '010'),
    ('career_profiles', 'primary_target_role', '010'),
    ('career_profiles', 'onboarding_completed_at', '010'),
    ('career_profiles', 'first_resume_unlocked_at', '010'),
    ('career_profiles', 'professional_field', '017'),
    ('skill_catalog', 'domain_slug', '017'),
    ('skill_catalog', 'assessment_eligible', '017'),
    ('skill_catalog', 'difficulty_levels', '017'),
    ('users', 'entitlement_tier', '013'),
    ('users', 'is_founder_lifetime', '013'),
    ('users', 'token_version', '013'),
    ('users', 'cancel_at_period_end', '016')
)
SELECT
  e.migration_ref,
  e.tbl AS table_name,
  e.col AS column_name,
  (c.column_name IS NOT NULL) AS exists_in_db,
  c.data_type
FROM expected_columns e
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = e.col
ORDER BY e.migration_ref, e.tbl, e.col;

-- 3) Existing vs Missing Functions Required by 006..020 (with exact signature matching)
WITH expected_funcs(fn_name, identity_args, migration_ref) AS (
  VALUES
    ('update_updated_at_column', '', '006'),
    ('start_assessment_attempt_atomic', 'uuid, uuid, uuid, text, integer, integer, integer, uuid[]', '010/012'),
    ('save_assessment_answers_atomic', 'uuid, uuid, integer, jsonb', '010'),
    ('submit_assessment_attempt_atomic', 'uuid, uuid, jsonb, jsonb, integer', '010'),
    ('increment_otp_attempt_atomic', 'text, uuid, integer', '013'),
    ('activate_verified_order', 'text, text, uuid, text, integer, text', '016'),
    ('prevent_audit_history_mutation', '', '019'),
    ('bootstrap_initial_super_admin', 'text', '019')
)
SELECT
  e.migration_ref,
  e.fn_name,
  e.identity_args,
  (p.oid IS NOT NULL) AS exists_in_db,
  CASE WHEN p.oid IS NOT NULL THEN CASE WHEN p.prosecdef THEN 'DEFINER' ELSE 'INVOKER' END ELSE NULL END AS security_type,
  p.proconfig AS function_config
FROM expected_funcs e
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p
  ON p.pronamespace = n.oid
 AND p.proname = e.fn_name
 AND oidvectortypes(p.proargtypes) = e.identity_args
ORDER BY e.migration_ref, e.fn_name;

-- 4) Existing RLS Policies & Indexes Summary on public schema
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- 5) Check whether a migration tracking table exists (Supabase CLI / custom)
SELECT tablename AS tracking_table
FROM pg_tables
WHERE schemaname IN ('public', 'supabase_migrations')
  AND tablename LIKE '%migration%';

-- 6) Verify public.get_user_by_email(text) security settings & effective grants
SELECT
  p.proname AS function_name,
  oidvectortypes(p.proargtypes) AS identity_args,
  pg_get_userbyid(p.proowner) AS owner_role,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config,
  COALESCE((
    SELECT bool_or(acl.grantee = 0 AND acl.privilege_type = 'EXECUTE')
    FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
  ), false) AS public_can_exec,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'get_user_by_email'
  AND oidvectortypes(p.proargtypes) = 'text';

SELECT grantee, privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public' AND routine_name = 'get_user_by_email'
ORDER BY grantee;

-- 7) Existing Triggers in public schema (read-only)
SELECT event_object_table AS table_name, trigger_name, event_manipulation, action_timing
FROM information_schema.triggers
WHERE trigger_schema = 'public'
ORDER BY event_object_table, trigger_name;

-- 8) Existing Table Grants for anon / authenticated / service_role (read-only)
SELECT table_name, grantee, privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

-- 9) Existing Dataset & User Data Row Counts via pg_stat_user_tables (read-only, never fails on missing tables)
SELECT
  relname AS table_name,
  n_live_tup AS estimated_live_rows
FROM pg_stat_user_tables
WHERE schemaname = 'public'
ORDER BY relname;
