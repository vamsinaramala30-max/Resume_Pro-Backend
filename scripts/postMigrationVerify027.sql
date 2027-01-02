-- ============================================================================
-- Post-Migration Verification Script for Migration 027 (READ-ONLY)
-- Run in Supabase SQL Editor ONLY AFTER Migration 027 (manual owner bootstrap)
-- has been executed.
--
-- Pre-conditions for Migration 027:
--   1. Migrations 001 through 026 have been applied and verified.
--   2. Owner user has registered and verified their email (email_verified = true).
-- ============================================================================

-- 1. Verify super_admin bootstrap status & prerequisites (guarded, PII-free)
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
      SELECT count(*) = 5 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_profiles'
        AND column_name IN ('user_id', 'admin_role_id', 'is_active', 'mfa_enabled', 'created_at')
    ) AS has_admin_profile_cols,
    (
      SELECT count(*) = 2 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_roles'
        AND column_name IN ('id', 'slug')
    ) AS has_admin_role_cols
)
SELECT
  CASE
    WHEN p.has_users AND p.has_users_cols AND p.has_admin_roles AND p.has_admin_role_cols
      AND p.has_admin_profiles AND p.has_admin_profile_cols THEN 'OK'
    ELSE 'SKIPPED_MISSING_DEPENDENCY'
  END AS check_status,
  p.has_users,
  p.has_admin_roles,
  p.has_admin_profiles,
  p.has_bootstrap_fn,
  CASE
    WHEN p.has_users AND p.has_users_cols AND p.has_admin_roles AND p.has_admin_role_cols
      AND p.has_admin_profiles AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.users u JOIN public.admin_profiles ap ON ap.user_id = u.id JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true AND u.role = ''admin'' AND u.account_status = ''active'' AND u.email_verified = true',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS verified_active_super_admin_count,
  CASE
    WHEN p.has_admin_roles AND p.has_admin_role_cols AND p.has_admin_profiles AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/cnt/text()', query_to_xml(
        'SELECT count(*) AS cnt FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' AND ap.is_active = true AND ap.mfa_enabled = true',
        false, false, ''
      )))[1]::text::bigint
    )
    ELSE NULL
  END AS mfa_enabled_super_admin_count,
  CASE
    WHEN p.has_admin_roles AND p.has_admin_role_cols AND p.has_admin_profiles AND p.has_admin_profile_cols THEN (
      SELECT (xpath('/table/row/ts/text()', query_to_xml(
        'SELECT min(ap.created_at)::text AS ts FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin''',
        false, false, ''
      )))[1]::text
    )
    ELSE NULL
  END AS earliest_super_admin_created_at
FROM prereqs p;

-- 2. Verify bootstrap_initial_super_admin EXECUTE grants remain restricted to service_role
SELECT grantee, privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public'
  AND routine_name = 'bootstrap_initial_super_admin'
ORDER BY grantee, privilege_type;

-- 3. Verify total active super_admin count (expected: 1 after initial bootstrap, guarded)
WITH prereqs AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_roles') AS has_admin_roles,
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_profiles') AS has_admin_profiles,
    (
      SELECT count(*) = 2 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_profiles'
        AND column_name IN ('admin_role_id', 'is_active')
    ) AS has_admin_profile_cols,
    (
      SELECT count(*) = 2 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'admin_roles'
        AND column_name IN ('id', 'slug')
    ) AS has_admin_role_cols
)
SELECT
  'OK'::text AS check_status,
  x.admin_role,
  x.active_count,
  x.total_count
FROM prereqs p
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols THEN query_to_xml(
      'SELECT ar.slug::text AS admin_role, COUNT(*) FILTER (WHERE ap.is_active = true)::bigint AS active_count, COUNT(*)::bigint AS total_count FROM public.admin_profiles ap JOIN public.admin_roles ar ON ar.id = ap.admin_role_id WHERE ar.slug = ''super_admin'' GROUP BY ar.slug',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    admin_role TEXT PATH 'admin_role',
    active_count BIGINT PATH 'active_count',
    total_count BIGINT PATH 'total_count'
) x
WHERE p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols
UNION ALL
SELECT
  'SKIPPED_MISSING_DEPENDENCY'::text AS check_status,
  NULL::text, NULL::bigint, NULL::bigint
FROM prereqs p
WHERE NOT (p.has_admin_roles AND p.has_admin_profiles AND p.has_admin_role_cols AND p.has_admin_profile_cols);
