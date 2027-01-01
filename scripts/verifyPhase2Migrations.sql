-- ============================================================================
-- Staging / Pre-Flight Verification Script for Migrations 017, 018, 019, 020
-- Run in Supabase SQL Editor (Staging first, then Production after approval).
-- Read-only verification queries (safe to run anytime).
-- ============================================================================

-- 1) Verify 017 & 018 Taxonomy State
SELECT 'professional_domains' AS table_name, count(*) AS row_count FROM public.professional_domains
UNION ALL SELECT 'professional_roles', count(*) FROM public.professional_roles
UNION ALL SELECT 'role_skill_mappings', count(*) FROM public.role_skill_mappings
UNION ALL SELECT 'skill_categories', count(*) FROM public.skill_categories
UNION ALL SELECT 'skill_catalog', count(*) FROM public.skill_catalog
UNION ALL SELECT 'assessment_questions', count(*) FROM public.assessment_questions
UNION ALL SELECT 'assessment_results', count(*) FROM public.assessment_results;

-- 2) Verify 017 columns on skill_catalog and career_profiles
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'skill_catalog' AND column_name IN ('domain_slug', 'assessment_eligible', 'difficulty_levels'))
    OR (table_name = 'career_profiles' AND column_name = 'professional_field')
  )
ORDER BY table_name, column_name;

-- 3) Verify all 019 & 020 tables exist and have RLS enabled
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

-- 4) Verify seeded Admin Roles and Permissions counts
SELECT r.slug AS role_slug, r.hierarchy_level, count(rp.permission_id) AS permission_count
FROM public.admin_roles r
LEFT JOIN public.admin_role_permissions rp ON rp.role_id = r.id
GROUP BY r.slug, r.hierarchy_level
ORDER BY r.hierarchy_level DESC;

-- 5) Verify append-only triggers exist on data_change_history and security_audit_logs
SELECT event_object_table AS table_name, trigger_name, event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
  AND trigger_name IN ('trg_data_change_history_immutable', 'trg_security_audit_logs_immutable')
ORDER BY event_object_table, event_manipulation;

-- 6) Verify Foreign-Key Integrity (should return 0 rows for all checks)
SELECT 'orphan_roles' AS check_name, count(*) AS issue_count
FROM public.professional_roles r
LEFT JOIN public.professional_domains d ON d.id = r.domain_id
WHERE d.id IS NULL
UNION ALL
SELECT 'orphan_role_skill_mappings', count(*)
FROM public.role_skill_mappings m
LEFT JOIN public.professional_roles r ON r.id = m.role_id
LEFT JOIN public.skill_catalog s ON s.id = m.skill_id
WHERE r.id IS NULL OR s.id IS NULL
UNION ALL
SELECT 'orphan_questions', count(*)
FROM public.assessment_questions q
LEFT JOIN public.skill_catalog s ON s.id = q.skill_id
WHERE s.id IS NULL;

-- 7) Verify Duplicate Detection (should return 0 rows)
SELECT 'duplicate_skill_names' AS check_name, lower(name) AS key_val, count(*) AS cnt
FROM public.skill_catalog
GROUP BY lower(name)
HAVING count(*) > 1
UNION ALL
SELECT 'duplicate_role_names', lower(name), count(*)
FROM public.professional_roles
GROUP BY lower(name)
HAVING count(*) > 1;

-- 8) Verify Database Functions (Assessment RPCs, Audit & Admin Bootstrap)
SELECT routine_name, security_type
FROM information_schema.routines
WHERE routine_schema = 'public'
  AND routine_name IN (
    'start_assessment_attempt_atomic',
    'save_assessment_answers_atomic',
    'submit_assessment_attempt_atomic',
    'prevent_audit_history_mutation',
    'bootstrap_initial_super_admin'
  )
ORDER BY routine_name;
