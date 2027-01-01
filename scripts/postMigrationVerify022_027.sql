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

-- 3. Verify seeded subscription plans
SELECT id, name, db_plan, billing_cycle, duration_days, price_minor, currency, max_resumes, ai_daily_limit, is_active
FROM public.subscription_plans
ORDER BY id;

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

-- 5. Verify Storage buckets
SELECT id, name, public, file_size_limit
FROM storage.buckets
WHERE id IN ('avatars', 'career-documents', 'payment-proofs')
ORDER BY id;

-- 6. Verify owner bootstrap status (non-mutating read)
SELECT u.id, u.email, u.role, u.email_verified, ap.is_active AS admin_active, ar.slug AS admin_role, ap.mfa_enabled
FROM public.users u
LEFT JOIN public.admin_profiles ap ON ap.user_id = u.id
LEFT JOIN public.admin_roles ar ON ar.id = ap.admin_role_id
WHERE lower(u.email) = 'vamsinaramala30@gmail.com';
