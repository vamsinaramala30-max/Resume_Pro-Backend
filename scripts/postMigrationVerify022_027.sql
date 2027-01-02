-- Post-Migration Verification Script for Migrations 022 through 027 (READ-ONLY)
-- Run in Supabase SQL Editor AFTER applying 022-026 (and optionally 027) to verify schema integrity.

-- 1. Verify users.last_login & career_profiles/resumes new columns
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'users' AND column_name = 'last_login')
    OR (table_name = 'career_profiles' AND column_name IN (
      'user_category', 'onboarding_status', 'onboarding_step',
      'onboarding_answers', 'recommended_level', 'recommended_format'
    ))
    OR (table_name = 'resumes' AND column_name IN ('resume_level', 'resume_format', 'user_category'))
  )
ORDER BY table_name, column_name;

-- 2. Verify new tables exist and have RLS enabled
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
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

-- 3. Verify seeded subscription plans (guarded)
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

-- 4. Verify SECURITY DEFINER & search_path hardening on functions
SELECT p.proname, p.prosecdef AS is_security_definer, p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'update_updated_at_column',
    'prevent_audit_history_mutation',
    'bootstrap_initial_super_admin',
    'approve_payment_request',
    'reject_payment_request'
  )
ORDER BY p.proname;

-- 5. Verify Storage buckets and storage.objects RLS (guarded)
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
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit') AS has_limit
)
SELECT
  'OK'::text AS check_status,
  x.id, x.name, x.is_public, x.file_size_limit
FROM has_b hb
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN hb.has_buckets AND hb.has_id THEN query_to_xml(
      'SELECT id::text, ' ||
      CASE WHEN hb.has_name THEN 'name::text' ELSE 'NULL::text' END || ' AS name, ' ||
      CASE WHEN hb.has_public THEN 'public::boolean' ELSE 'NULL::boolean' END || ' AS is_public, ' ||
      CASE WHEN hb.has_limit THEN 'file_size_limit::bigint' ELSE 'NULL::bigint' END || ' AS file_size_limit ' ||
      'FROM storage.buckets WHERE id IN (''avatars'', ''career-documents'', ''payment-proofs'') ORDER BY id',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    id TEXT PATH 'id',
    name TEXT PATH 'name',
    is_public BOOLEAN PATH 'is_public',
    file_size_limit BIGINT PATH 'file_size_limit'
) x
WHERE hb.has_buckets AND hb.has_id
UNION ALL
SELECT
  CASE WHEN NOT hb.has_buckets THEN 'MISSING_PREREQ_TABLE: storage.buckets' ELSE 'MISSING_PREREQ_COLUMN: storage.buckets.id' END,
  NULL::text, NULL::text, NULL::boolean, NULL::bigint
FROM has_b hb
WHERE NOT (hb.has_buckets AND hb.has_id);

-- 6. Verify owner bootstrap status (non-mutating, guarded, PII-free)
WITH prereqs AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'users') AS has_users,
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_roles') AS has_admin_roles,
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_profiles') AS has_admin_profiles,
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
