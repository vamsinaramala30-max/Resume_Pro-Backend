-- ============================================================================
-- Read-Only Verification Script for Migrations 022 through 028
-- Safe to run in Supabase SQL Editor or CI PostgreSQL: zero DDL, zero DML.
-- ============================================================================

-- 1. Verify columns added in migrations 022, 023, and 028
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'users' AND column_name = 'last_login')
    OR (table_name = 'career_profiles' AND column_name IN (
      'user_category',
      'onboarding_status',
      'onboarding_step',
      'onboarding_answers',
      'recommended_level',
      'recommended_format'
    ))
    OR (table_name = 'resumes' AND column_name IN (
      'resume_level',
      'resume_format',
      'user_category'
    ))
    OR (table_name = 'email_verification_tokens' AND column_name = 'purpose')
  )
ORDER BY table_name, column_name;

-- 2. Verify CHECK / UNIQUE constraints introduced in 023, 024, 025, 026, and 028
SELECT
  cn.nspname || '.' || cls.relname AS table_name,
  c.conname AS constraint_name,
  c.contype AS constraint_type,
  pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
JOIN pg_class cls ON cls.oid = c.conrelid
JOIN pg_namespace cn ON cn.oid = cls.relnamespace
WHERE cn.nspname = 'public'
  AND (
    c.conname IN (
      'career_profiles_onboarding_status_check',
      'career_profiles_recommended_level_check',
      'resumes_resume_level_check',
      'resumes_resume_format_check',
      'email_verification_tokens_purpose_check'
    )
    OR cls.relname IN (
      'resume_usage',
      'subscription_plans',
      'user_subscriptions',
      'payment_requests',
      'payment_approvals',
      'notifications'
    )
  )
ORDER BY table_name, constraint_name;

-- 3. Verify indexes (022 dropped redundant idx, 023-028 created indexes)
SELECT
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_career_profiles_user_id'
  ) AS redundant_idx_career_profiles_user_id_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_resumes_user_level'
  ) AS idx_resumes_user_level_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_user_subscriptions_user_status'
  ) AS idx_user_subscriptions_user_status_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_payment_requests_user_status'
  ) AS idx_payment_requests_user_status_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_payment_requests_status_created'
  ) AS idx_payment_requests_status_created_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_payment_requests_ref_active_unique'
  ) AS idx_payment_requests_ref_active_unique_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_notifications_user_unread_created'
  ) AS idx_notifications_user_unread_created_present,
  EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'idx_evt_user_purpose_used_created'
  ) AS idx_evt_user_purpose_used_created_present;

-- 4. Verify new tables exist and have RLS enabled (024, 025, 026)
SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'resume_usage',
    'subscription_plans',
    'user_subscriptions',
    'payment_requests',
    'payment_approvals',
    'notifications'
  )
ORDER BY c.relname;

-- 5. Verify table-level privileges & RLS policies (024, 025, 026)
SELECT
  table_name,
  grantee,
  privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND table_name IN (
    'resume_usage',
    'subscription_plans',
    'user_subscriptions',
    'payment_requests',
    'payment_approvals',
    'notifications'
  )
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

SELECT
  tablename,
  policyname,
  cmd,
  roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'resume_usage',
    'subscription_plans',
    'user_subscriptions',
    'payment_requests',
    'payment_approvals',
    'notifications'
  )
ORDER BY tablename, policyname;

-- 6. Verify triggers created in 024 and 025 (including enabled mode & immutability flags)
SELECT
  c.relname AS table_name,
  t.tgname AS trigger_name,
  t.tgenabled AS trigger_enabled_mode,
  (t.tgtype & 2) <> 0 AS is_before_trigger,
  (t.tgtype & 8) <> 0 AS fires_on_delete,
  (t.tgtype & 16) <> 0 AS fires_on_update,
  p.proname AS trigger_function
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname IN (
    'resume_usage',
    'subscription_plans',
    'user_subscriptions',
    'payment_requests',
    'payment_approvals',
    'data_change_history',
    'security_audit_logs'
  )
ORDER BY c.relname, t.tgname;

-- 7. Verify SECURITY DEFINER, search_path, 028 purpose isolation, and EXECUTE grants on 022, 025, and 028 functions
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config,
  CASE
    WHEN p.proname = 'increment_otp_attempt_atomic' THEN
      (pg_get_functiondef(p.oid) ILIKE '%evt.purpose = p_token_type%')
    ELSE NULL
  END AS has_028_purpose_isolation,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'update_updated_at_column',
    'prevent_audit_history_mutation',
    'bootstrap_initial_super_admin',
    'approve_payment_request',
    'reject_payment_request',
    'increment_otp_attempt_atomic'
  )
ORDER BY p.proname, identity_args;

SELECT
  routine_name,
  grantee,
  privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public'
  AND routine_name IN (
    'bootstrap_initial_super_admin',
    'approve_payment_request',
    'reject_payment_request',
    'increment_otp_attempt_atomic'
  )
ORDER BY routine_name, grantee, privilege_type;

-- 8. Verify seeded subscription_plans and resume_usage backfill parity (024, guarded)
WITH tbl AS (
  SELECT
    (to_regclass('public.subscription_plans') IS NOT NULL) AS has_plans,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'id') AS has_id,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'name') AS has_name,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'db_plan') AS has_db_plan,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'billing_cycle') AS has_billing_cycle,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'duration_days') AS has_duration_days,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'price_minor') AS has_price_minor,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'currency') AS has_currency,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'max_resumes') AS has_max_resumes,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'ai_daily_limit') AS has_ai_daily_limit,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'is_active') AS has_is_active
)
SELECT
  'OK'::text AS check_status,
  x.id, x.name, x.db_plan, x.billing_cycle, x.duration_days,
  x.price_minor, x.currency, x.max_resumes, x.ai_daily_limit, x.is_active
FROM tbl t
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN t.has_plans AND t.has_id AND t.has_name AND t.has_db_plan AND t.has_billing_cycle
      AND t.has_duration_days AND t.has_price_minor AND t.has_currency
      AND t.has_max_resumes AND t.has_ai_daily_limit AND t.has_is_active THEN
      query_to_xml(
        'SELECT id::text, name::text, db_plan::text, billing_cycle::text, duration_days::int, price_minor::bigint, currency::text, max_resumes::int, ai_daily_limit::int, is_active::boolean FROM public.subscription_plans ORDER BY id',
        false, false, ''
      )
    ELSE NULL::xml
  END
  COLUMNS
    id TEXT PATH 'id',
    name TEXT PATH 'name',
    db_plan TEXT PATH 'db_plan',
    billing_cycle TEXT PATH 'billing_cycle',
    duration_days INT PATH 'duration_days',
    price_minor BIGINT PATH 'price_minor',
    currency TEXT PATH 'currency',
    max_resumes INT PATH 'max_resumes',
    ai_daily_limit INT PATH 'ai_daily_limit',
    is_active BOOLEAN PATH 'is_active'
) x
WHERE t.has_plans AND t.has_id AND t.has_name AND t.has_db_plan AND t.has_billing_cycle
  AND t.has_duration_days AND t.has_price_minor AND t.has_currency
  AND t.has_max_resumes AND t.has_ai_daily_limit AND t.has_is_active
UNION ALL
SELECT
  CASE WHEN NOT t.has_plans THEN 'MISSING_PREREQ_TABLE: public.subscription_plans' ELSE 'MISSING_PREREQ_COLUMNS: public.subscription_plans' END,
  NULL::text, NULL::text, NULL::text, NULL::text, NULL::int, NULL::bigint, NULL::text, NULL::int, NULL::int, NULL::boolean
FROM tbl t
WHERE NOT (t.has_plans AND t.has_id AND t.has_name AND t.has_db_plan AND t.has_billing_cycle
  AND t.has_duration_days AND t.has_price_minor AND t.has_currency
  AND t.has_max_resumes AND t.has_ai_daily_limit AND t.has_is_active);

WITH tbl AS (
  SELECT
    (to_regclass('public.resume_usage') IS NOT NULL) AS has_resume_usage,
    (to_regclass('public.resumes') IS NOT NULL) AS has_resumes,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'resumes' AND column_name = 'user_id') AS has_user_id
)
SELECT
  CASE
    WHEN t.has_resume_usage AND t.has_resumes AND t.has_user_id THEN 'OK'
    ELSE CONCAT_WS('; ',
      CASE WHEN NOT t.has_resume_usage THEN 'MISSING_PREREQ_TABLE: public.resume_usage' END,
      CASE WHEN NOT t.has_resumes THEN 'MISSING_PREREQ_TABLE: public.resumes' END,
      CASE WHEN t.has_resumes AND NOT t.has_user_id THEN 'MISSING_PREREQ_COLUMN: public.resumes.user_id' END
    )
  END AS check_status,
  CASE
    WHEN t.has_resume_usage THEN (xpath('/table/row/cnt/text()', query_to_xml('SELECT COUNT(*)::bigint AS cnt FROM public.resume_usage', false, false, '')))[1]::text::bigint
    ELSE NULL
  END AS resume_usage_rows,
  CASE
    WHEN t.has_resumes AND t.has_user_id THEN (xpath('/table/row/cnt/text()', query_to_xml('SELECT COUNT(DISTINCT user_id)::bigint AS cnt FROM public.resumes', false, false, '')))[1]::text::bigint
    ELSE NULL
  END AS distinct_resume_users
FROM tbl t;

-- 9. Verify Storage buckets (026) and storage.objects RLS & policies (guarded)
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'storage'
  AND c.relname IN ('buckets', 'objects')
ORDER BY c.relname;

WITH has_b AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'storage' AND tablename = 'buckets') AS has_buckets,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'id') AS has_id,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'name') AS has_name,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'public') AS has_public,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit') AS has_limit,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types') AS has_mimes
)
SELECT
  'OK'::text AS check_status,
  x.id, x.name, x.is_public, x.file_size_limit,
  string_to_array(NULLIF(x.allowed_mime_types, ''), ',') AS allowed_mime_types
FROM has_b hb
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN hb.has_buckets AND hb.has_id THEN query_to_xml(
      'SELECT id::text, ' ||
      CASE WHEN hb.has_name THEN 'name::text' ELSE 'NULL::text' END || ' AS name, ' ||
      CASE WHEN hb.has_public THEN 'public::boolean' ELSE 'NULL::boolean' END || ' AS is_public, ' ||
      CASE WHEN hb.has_limit THEN 'file_size_limit::bigint' ELSE 'NULL::bigint' END || ' AS file_size_limit, ' ||
      CASE WHEN hb.has_mimes THEN 'COALESCE(array_to_string(allowed_mime_types, '',''), '''')' ELSE '''''::text' END || ' AS allowed_mime_types ' ||
      'FROM storage.buckets WHERE id IN (''avatars'', ''career-documents'', ''payment-proofs'') ORDER BY id',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    id TEXT PATH 'id',
    name TEXT PATH 'name',
    is_public BOOLEAN PATH 'is_public',
    file_size_limit BIGINT PATH 'file_size_limit',
    allowed_mime_types TEXT PATH 'allowed_mime_types'
) x
WHERE hb.has_buckets AND hb.has_id
UNION ALL
SELECT
  CASE WHEN NOT hb.has_buckets THEN 'MISSING_PREREQ_TABLE: storage.buckets' ELSE 'MISSING_PREREQ_COLUMN: storage.buckets.id' END,
  NULL::text, NULL::text, NULL::boolean, NULL::bigint, NULL::text[]
FROM has_b hb
WHERE NOT (hb.has_buckets AND hb.has_id);

SELECT
  policyname,
  permissive,
  cmd,
  roles,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'storage'
  AND tablename = 'objects'
ORDER BY policyname;

-- 10. Verify super_admin bootstrap & entitlement consistency (027/016/025, guarded & PII-free)
WITH prereqs AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users') AS has_users,
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_roles') AS has_admin_roles,
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_profiles') AS has_admin_profiles,
    (to_regprocedure('public.bootstrap_initial_super_admin(text)') IS NOT NULL) AS has_bootstrap_fn,
    (
      SELECT count(*) = 4 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
        AND column_name IN ('id', 'role', 'email_verified', 'account_status')
    ) AS has_users_cols,
    (
      SELECT count(*) = 4 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_profiles'
        AND column_name IN ('user_id', 'admin_role_id', 'is_active', 'mfa_enabled')
    ) AS has_admin_profile_cols,
    (
      SELECT count(*) = 2 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_roles'
        AND column_name IN ('id', 'slug')
    ) AS has_admin_role_cols
)
SELECT
  CASE
    WHEN p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols
      AND p.has_users AND p.has_users_cols THEN 'OK'
    ELSE 'SKIPPED_MISSING_DEPENDENCY'
  END AS check_status,
  p.has_users,
  p.has_admin_roles,
  p.has_admin_profiles,
  p.has_bootstrap_fn,
  CASE
    WHEN p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS active_super_admin_count,
  CASE
    WHEN p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true AND ap.mfa_enabled = true',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS mfa_enabled_super_admin_count,
  CASE
    WHEN p.has_users AND p.has_users_cols AND p.has_admin_roles AND p.has_admin_role_cols
      AND p.has_admin_profiles AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.users u JOIN public.admin_profiles ap ON ap.user_id = u.id JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true AND u.role = ''admin'' AND u.email_verified = true AND u.account_status = ''active''',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS verified_active_super_admin_count
FROM prereqs p;

WITH cols AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users') AS has_users,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='plan') AS has_plan,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='entitlement_tier') AS has_ent,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='subscription_status') AS has_sub_status,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='is_founder_lifetime') AS has_founder
)
SELECT
  'OK'::text AS check_status,
  x.plan, x.entitlement_tier, x.subscription_status, x.is_founder_lifetime, x.user_count
FROM cols c
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN c.has_users AND c.has_plan AND c.has_ent AND c.has_sub_status AND c.has_founder THEN query_to_xml(
      'SELECT plan::text, entitlement_tier::text, subscription_status::text, is_founder_lifetime, count(*)::bigint AS user_count FROM public.users GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    plan TEXT PATH 'plan',
    entitlement_tier TEXT PATH 'entitlement_tier',
    subscription_status TEXT PATH 'subscription_status',
    is_founder_lifetime BOOLEAN PATH 'is_founder_lifetime',
    user_count BIGINT PATH 'user_count'
) x
WHERE c.has_users AND c.has_plan AND c.has_ent AND c.has_sub_status AND c.has_founder
UNION ALL
SELECT
  'SKIPPED_MISSING_DEPENDENCY'::text AS check_status,
  NULL::text, NULL::text, NULL::text, NULL::boolean, NULL::bigint
FROM cols c
WHERE NOT (c.has_users AND c.has_plan AND c.has_ent AND c.has_sub_status AND c.has_founder);
