-- ============================================================================
-- resume_pro_dev: Non-Conflicting Migration History & Per-Migration Verification
-- ============================================================================
-- Uses public.app_migration_history (does NOT touch supabase_migrations.schema_migrations).
-- ============================================================================

-- A) Create non-conflicting migration tracking table (run once in resume_pro_dev)
CREATE TABLE IF NOT EXISTS public.app_migration_history (
  version TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes TEXT NOT NULL DEFAULT ''
);
ALTER TABLE public.app_migration_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_migration_history FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'app_migration_history'
      AND policyname = 'Service role manages app migration history'
  ) THEN
    CREATE POLICY "Service role manages app migration history"
      ON public.app_migration_history FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;
END $$;

-- B) Per-Migration Read-Only Verification Queries (run after each migration)
-- Verify 001..005: Core Auth, Resumes, Payments, Versions, Cover Letters
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'users', 'resumes', 'payments', 'subscribers',
    'email_verification_tokens', 'password_reset_tokens',
    'resume_versions', 'ai_usage_logs', 'cover_letters'
  )
ORDER BY tablename;

-- Verify 006..009: Career Workspace, Unified Profile, RPC Hardening
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'document_folders', 'career_documents', 'document_versions',
    'career_profiles', 'job_applications', 'interviews', 'career_activities'
  )
ORDER BY tablename;

SELECT routine_name, security_type
FROM information_schema.routines
WHERE routine_schema = 'public'
  AND routine_name IN (
    'soft_delete_career_document', 'finalize_career_document_delete',
    'delete_cover_letter_atomic', 'create_career_document_version_atomic'
  )
ORDER BY routine_name;

-- Verify 010..012: Skill Assessment Engine & Base Seed
SELECT 'skill_categories' AS tbl, count(*) FROM public.skill_categories
UNION ALL SELECT 'skill_catalog', count(*) FROM public.skill_catalog
UNION ALL SELECT 'skill_topics', count(*) FROM public.skill_topics
UNION ALL SELECT 'assessment_questions', count(*) FROM public.assessment_questions;

-- Verify 013 & 016: Security, Audit Logs & Billing Hardening (014/015 absent in repo)
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('payment_webhook_events', 'security_audit_logs', 'payment_refunds')
ORDER BY tablename;

-- Verify 017 & 018: Expanded Taxonomy & Role Mappings
SELECT 'professional_domains' AS tbl, count(*) FROM public.professional_domains
UNION ALL SELECT 'professional_roles', count(*) FROM public.professional_roles
UNION ALL SELECT 'role_skill_mappings', count(*) FROM public.role_skill_mappings
UNION ALL SELECT 'skill_catalog', count(*) FROM public.skill_catalog
UNION ALL SELECT 'assessment_questions', count(*) FROM public.assessment_questions;

-- Verify 019 & 020: Admin RBAC, MFA, Change History, Security Events & AI Queue
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN (
    'admin_roles', 'admin_permissions', 'admin_role_permissions', 'admin_profiles',
    'data_change_history', 'security_events',
    'skill_prerequisites', 'skill_versions', 'assessment_test_configurations',
    'ai_generation_jobs', 'ai_review_queue', 'ai_generation_logs', 'data_import_jobs'
  )
ORDER BY tablename;

-- Verify 021: get_user_by_email Hardening (expect is_security_definer = false, 0 grants)
SELECT
  p.proname,
  pg_get_userbyid(p.proowner) AS owner_role,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname = 'get_user_by_email';

SELECT grantee, privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public' AND routine_name = 'get_user_by_email';
