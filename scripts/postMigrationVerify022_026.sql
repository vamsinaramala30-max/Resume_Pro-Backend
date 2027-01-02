-- ============================================================================
-- Post-Migration Verification Script for Migrations 022 through 026 (READ-ONLY)
-- Run in Supabase SQL Editor IMMEDIATELY AFTER applying 022-026 (before 027).
-- Contains NO checks that depend on Migration 027 (owner bootstrap).
-- ============================================================================

-- 1. Verify users.last_login & career_profiles/resumes new columns (022, 023)
SELECT table_name, column_name, data_type, is_nullable, column_default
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

-- 2. Verify redundant index idx_career_profiles_user_id was dropped (022) and idx_resumes_user_level exists (023)
SELECT
  EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_career_profiles_user_id') AS redundant_idx_still_present,
  EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_resumes_user_level') AS resumes_user_level_idx_present;

-- 3. Verify new tables exist and have RLS enabled (024, 025, 026)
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

-- 4. Verify RLS policies & table privileges on new tables (024, 025, 026)
SELECT tablename, policyname, cmd, roles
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

-- 5. Verify seeded subscription plans (024, guarded)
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

-- 6. Verify resume_usage backfill count vs resumes distinct users (024, guarded)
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

-- 7. Verify SECURITY DEFINER & search_path hardening on 022/025 functions
SELECT
  p.proname,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  p.proconfig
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

-- 8. Verify EXECUTE grants on 022/025 RPCs
SELECT routine_name, grantee, privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public'
  AND routine_name IN (
    'bootstrap_initial_super_admin',
    'approve_payment_request',
    'reject_payment_request'
  )
ORDER BY routine_name, grantee, privilege_type;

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
