-- ============================================================================
-- RESUME PRO — PRODUCTION MIGRATION GAP AUDIT (001–021)
-- ============================================================================
-- STRICTLY READ-ONLY: Contains ONLY SELECT statements (plus guarded query_to_xml
-- reads that never execute if a table or column is missing).
-- Zero DDL, zero DML, zero permission/policy/storage modifications.
-- Run in Supabase SQL Editor. Each section is safe to run independently or all
-- together.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SECTION 1: ENVIRONMENT, EXTENSIONS & MIGRATION TRACKING DISCOVERY
-- ----------------------------------------------------------------------------
SELECT
  current_database() AS database_name,
  current_user AS executed_as,
  current_setting('server_version_num')::integer AS server_version_num,
  version() AS postgres_version,
  EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') AS has_pgcrypto;

SELECT
  schemaname,
  tablename,
  tableowner
FROM pg_tables
WHERE schemaname IN ('public', 'supabase_migrations')
  AND (tablename ILIKE '%migration%' OR schemaname = 'supabase_migrations')
ORDER BY schemaname, tablename;

-- ----------------------------------------------------------------------------
-- SECTION 2: EXPECTED TABLES, RLS STATUS & APPROXIMATE ROW COUNTS (001–020)
-- ----------------------------------------------------------------------------
WITH expected_tables(migration_num, table_name) AS (
  VALUES
    ('001', 'users'),
    ('001', 'resumes'),
    ('001', 'payments'),
    ('001', 'subscribers'),
    ('002', 'email_verification_tokens'),
    ('002', 'password_reset_tokens'),
    ('004', 'resume_versions'),
    ('004', 'ai_usage_logs'),
    ('005', 'cover_letters'),
    ('006', 'document_folders'),
    ('006', 'career_documents'),
    ('006', 'document_versions'),
    ('006', 'career_profiles'),
    ('006', 'job_applications'),
    ('006', 'interviews'),
    ('006', 'career_activities'),
    ('010', 'skill_categories'),
    ('010', 'skill_catalog'),
    ('010', 'skill_topics'),
    ('010', 'assessment_questions'),
    ('010', 'user_skill_requirements'),
    ('010', 'assessment_attempts'),
    ('010', 'assessment_attempt_questions'),
    ('010', 'assessment_responses'),
    ('010', 'assessment_results'),
    ('013', 'payment_webhook_events'),
    ('013', 'security_audit_logs'),
    ('016', 'payment_refunds'),
    ('017', 'professional_domains'),
    ('017', 'professional_roles'),
    ('017', 'role_skill_mappings'),
    ('019', 'admin_roles'),
    ('019', 'admin_permissions'),
    ('019', 'admin_role_permissions'),
    ('019', 'admin_profiles'),
    ('019', 'data_change_history'),
    ('019', 'security_events'),
    ('020', 'skill_prerequisites'),
    ('020', 'skill_versions'),
    ('020', 'assessment_test_configurations'),
    ('020', 'ai_generation_jobs'),
    ('020', 'ai_review_queue'),
    ('020', 'ai_generation_logs'),
    ('020', 'data_import_jobs')
)
SELECT
  e.migration_num,
  e.table_name,
  (t.tablename IS NOT NULL) AS exists_in_db,
  COALESCE(t.rowsecurity, false) AS rls_enabled,
  CASE
    WHEN c.oid IS NOT NULL THEN GREATEST(0, c.reltuples::bigint)
    ELSE NULL
  END AS approx_rows
FROM expected_tables e
LEFT JOIN pg_tables t
  ON t.schemaname = 'public' AND t.tablename = e.table_name
LEFT JOIN pg_namespace n
  ON n.nspname = 'public'
LEFT JOIN pg_class c
  ON c.relnamespace = n.oid AND c.relname = e.table_name AND c.relkind IN ('r', 'p')
ORDER BY e.migration_num, e.table_name;

-- ----------------------------------------------------------------------------
-- SECTION 3: EXPECTED COLUMNS ON EXTENDED TABLES (001–020)
-- ----------------------------------------------------------------------------
WITH expected_columns(migration_num, table_name, column_name) AS (
  VALUES
    -- public.users (001, 003, 004, 013, 016)
    ('001', 'users', 'id'),
    ('001', 'users', 'email'),
    ('001', 'users', 'role'),
    ('001', 'users', 'plan'),
    ('001', 'users', 'subscription_status'),
    ('001', 'users', 'subscription_start_date'),
    ('001', 'users', 'subscription_end_date'),
    ('001', 'users', 'email_verified'),
    ('003', 'users', 'account_status'),
    ('003', 'users', 'phone'),
    ('003', 'users', 'bio'),
    ('003', 'users', 'location'),
    ('003', 'users', 'profession'),
    ('003', 'users', 'last_login'),
    ('004', 'users', 'preferences'),
    ('013', 'users', 'entitlement_tier'),
    ('013', 'users', 'is_founder_lifetime'),
    ('013', 'users', 'founder_granted_at'),
    ('013', 'users', 'founder_granted_by'),
    ('013', 'users', 'founder_revoked_at'),
    ('013', 'users', 'token_version'),
    ('013', 'users', 'failed_login_attempts'),
    ('013', 'users', 'locked_until'),
    ('013', 'users', 'password_changed_at'),
    ('016', 'users', 'cancel_at_period_end'),
    ('016', 'users', 'subscription_cancelled_at'),
    -- public.resumes (004, 006)
    ('004', 'resumes', 'schema_version'),
    ('004', 'resumes', 'template_id'),
    ('004', 'resumes', 'is_master'),
    ('004', 'resumes', 'share_slug'),
    ('004', 'resumes', 'is_public'),
    ('004', 'resumes', 'ats_score'),
    ('004', 'resumes', 'deleted_at'),
    ('006', 'resumes', 'folder_id'),
    ('006', 'resumes', 'tags'),
    ('006', 'resumes', 'is_favorite'),
    -- public.payments (001, 013, 016)
    ('001', 'payments', 'status'),
    ('013', 'payments', 'plan_id'),
    ('013', 'payments', 'refund_id'),
    ('013', 'payments', 'refunded_at'),
    ('013', 'payments', 'webhook_event_id'),
    -- public.cover_letters (006)
    ('006', 'cover_letters', 'folder_id'),
    ('006', 'cover_letters', 'tags'),
    ('006', 'cover_letters', 'is_favorite'),
    -- public.career_documents (009)
    ('009', 'career_documents', 'deleted_at'),
    ('009', 'career_documents', 'storage_cleanup_status'),
    ('009', 'career_documents', 'storage_cleanup_paths'),
    ('009', 'career_documents', 'storage_cleanup_error'),
    ('009', 'career_documents', 'storage_cleanup_attempts'),
    -- public.career_profiles (007, 010, 017)
    ('007', 'career_profiles', 'career_interests'),
    ('007', 'career_profiles', 'preferred_locations'),
    ('007', 'career_profiles', 'work_mode'),
    ('010', 'career_profiles', 'career_objective'),
    ('010', 'career_profiles', 'primary_target_role'),
    ('010', 'career_profiles', 'education_level'),
    ('010', 'career_profiles', 'experience_level'),
    ('010', 'career_profiles', 'onboarding_completed_at'),
    ('010', 'career_profiles', 'first_resume_unlocked_at'),
    ('017', 'career_profiles', 'professional_field'),
    -- public.skill_catalog (017)
    ('017', 'skill_catalog', 'domain_slug'),
    ('017', 'skill_catalog', 'assessment_eligible'),
    ('017', 'skill_catalog', 'difficulty_levels')
)
SELECT
  e.migration_num,
  e.table_name,
  e.column_name,
  (c.column_name IS NOT NULL) AS exists_in_db,
  c.data_type,
  c.is_nullable,
  c.column_default
FROM expected_columns e
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = e.table_name
 AND c.column_name = e.column_name
ORDER BY e.migration_num, e.table_name, e.column_name;

-- ----------------------------------------------------------------------------
-- SECTION 4: CONSTRAINTS AUDIT (CHECK, UNIQUE, FK) (001–020)
-- ----------------------------------------------------------------------------
WITH expected_constraints(migration_num, table_name, constraint_name) AS (
  VALUES
    ('001/013/016', 'payments', 'payments_status_check'),
    ('001', 'users', 'users_plan_check'),
    ('001', 'users', 'users_subscription_status_check'),
    ('007', 'career_profiles', 'career_profiles_work_mode_check'),
    ('009', 'career_documents', 'career_documents_storage_cleanup_status_check'),
    ('010', 'career_profiles', 'career_profiles_education_level_check'),
    ('010', 'career_profiles', 'career_profiles_experience_level_check'),
    ('010', 'user_skill_requirements', 'user_skill_req_latest_attempt_fkey'),
    ('010', 'user_skill_requirements', 'user_skill_req_best_attempt_fkey'),
    ('013', 'users', 'users_role_check'),
    ('013', 'users', 'users_entitlement_tier_check')
)
SELECT
  e.migration_num,
  e.table_name,
  e.constraint_name,
  (con.oid IS NOT NULL) AS exists_in_db,
  con.contype AS constraint_type,
  pg_get_constraintdef(con.oid) AS definition
FROM expected_constraints e
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class cls ON cls.relnamespace = n.oid AND cls.relname = e.table_name
LEFT JOIN pg_constraint con ON con.conrelid = cls.oid AND con.conname = e.constraint_name
ORDER BY e.migration_num, e.table_name, e.constraint_name;

-- Also list ALL CHECK constraints currently on public.users and public.payments
SELECT
  cls.relname AS table_name,
  con.conname AS constraint_name,
  pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class cls ON cls.oid = con.conrelid
JOIN pg_namespace n ON n.oid = cls.relnamespace
WHERE n.nspname = 'public'
  AND cls.relname IN ('users', 'payments')
  AND con.contype = 'c'
ORDER BY cls.relname, con.conname;

-- ----------------------------------------------------------------------------
-- SECTION 5: INDEXES AUDIT (001–020)
-- ----------------------------------------------------------------------------
WITH expected_indexes(migration_num, table_name, index_name) AS (
  VALUES
    ('001', 'users', 'idx_users_email'),
    ('001', 'users', 'idx_users_provider'),
    ('001', 'users', 'idx_users_google_id'),
    ('001', 'users', 'idx_users_plan'),
    ('001', 'users', 'idx_users_subscription_status'),
    ('001', 'users', 'idx_users_email_verified'),
    ('001', 'users', 'idx_users_refresh_token_hash'),
    ('001', 'resumes', 'idx_resumes_user_id'),
    ('001', 'resumes', 'idx_resumes_user_created'),
    ('001', 'payments', 'idx_payments_user_id'),
    ('001', 'payments', 'idx_payments_order_id'),
    ('001', 'payments', 'idx_payments_payment_id'),
    ('001', 'payments', 'idx_payments_status'),
    ('001', 'payments', 'idx_payments_user_created'),
    ('001', 'subscribers', 'idx_subscribers_email'),
    ('001', 'subscribers', 'idx_subscribers_status'),
    ('002', 'email_verification_tokens', 'idx_evt_user_id'),
    ('002', 'email_verification_tokens', 'idx_evt_expires_at'),
    ('002', 'email_verification_tokens', 'idx_evt_used'),
    ('002', 'password_reset_tokens', 'idx_prt_user_id'),
    ('002', 'password_reset_tokens', 'idx_prt_expires_at'),
    ('002', 'password_reset_tokens', 'idx_prt_used'),
    ('004', 'users', 'idx_users_role'),
    ('004', 'resumes', 'idx_resumes_user_active'),
    ('004', 'resumes', 'idx_resumes_share_slug_unique'),
    ('004', 'resume_versions', 'idx_rv_resume_version'),
    ('004', 'resume_versions', 'idx_rv_user_id'),
    ('004', 'ai_usage_logs', 'idx_ai_usage_user_created'),
    ('004/013/016', 'payments', 'idx_payments_payment_id_unique'),
    ('005', 'cover_letters', 'idx_cover_letters_user_updated'),
    ('006', 'document_folders', 'idx_document_folders_user_parent'),
    ('006', 'resumes', 'idx_resumes_folder_id'),
    ('006', 'cover_letters', 'idx_cover_letters_folder_id'),
    ('006', 'career_documents', 'idx_career_documents_user_updated'),
    ('006', 'career_documents', 'idx_career_documents_folder'),
    ('006', 'document_versions', 'idx_document_versions_entity'),
    ('006', 'job_applications', 'idx_job_applications_user_updated'),
    ('006', 'job_applications', 'idx_job_applications_user_status'),
    ('006', 'interviews', 'idx_interviews_user_scheduled'),
    ('006', 'career_activities', 'idx_career_activities_user_created'),
    ('008', 'document_versions', 'idx_document_versions_entity_unique_ver'),
    ('009', 'career_documents', 'idx_career_documents_user_active'),
    ('009', 'career_documents', 'idx_career_documents_cleanup_pending'),
    ('010', 'skill_categories', 'idx_skill_categories_active_order'),
    ('010', 'skill_catalog', 'idx_skill_catalog_category_active'),
    ('010', 'skill_catalog', 'idx_skill_catalog_kind_active'),
    ('010', 'skill_topics', 'idx_skill_topics_skill_order'),
    ('010', 'assessment_questions', 'idx_assessment_questions_topic_id'),
    ('010', 'assessment_questions', 'idx_assessment_questions_pool'),
    ('010', 'user_skill_requirements', 'idx_user_skill_req_user_status'),
    ('010', 'user_skill_requirements', 'idx_user_skill_req_skill_id'),
    ('010', 'user_skill_requirements', 'idx_user_skill_req_latest_attempt'),
    ('010', 'user_skill_requirements', 'idx_user_skill_req_best_attempt'),
    ('010', 'assessment_attempts', 'idx_assessment_attempts_one_active'),
    ('010', 'assessment_attempts', 'idx_assessment_attempts_user_skill_created'),
    ('010', 'assessment_attempts', 'idx_assessment_attempts_req_id'),
    ('010', 'assessment_attempts', 'idx_assessment_attempts_skill_id'),
    ('010', 'assessment_attempt_questions', 'idx_attempt_questions_attempt_order'),
    ('010', 'assessment_attempt_questions', 'idx_attempt_questions_user_question'),
    ('010', 'assessment_responses', 'idx_assessment_responses_attempt_user'),
    ('010', 'assessment_responses', 'idx_assessment_responses_question_id'),
    ('010', 'assessment_results', 'idx_assessment_results_user_created'),
    ('010', 'assessment_results', 'idx_assessment_results_user_skill'),
    ('010', 'assessment_results', 'idx_assessment_results_requirement_id'),
    ('012', 'resume_versions', 'idx_resume_versions_unique_number'),
    ('013', 'users', 'idx_users_founder_lifetime'),
    ('013', 'users', 'idx_users_entitlement_tier'),
    ('013', 'users', 'idx_users_locked_until'),
    ('013', 'security_audit_logs', 'idx_sal_user_created'),
    ('013', 'security_audit_logs', 'idx_sal_event_created'),
    ('016', 'payment_refunds', 'idx_payment_refunds_payment_id'),
    ('017', 'skill_catalog', 'idx_skill_catalog_domain_active'),
    ('017', 'professional_domains', 'idx_professional_domains_active_order'),
    ('017', 'professional_roles', 'idx_professional_roles_domain_active'),
    ('017', 'role_skill_mappings', 'idx_role_skill_mappings_role_active'),
    ('017', 'role_skill_mappings', 'idx_role_skill_mappings_skill_id'),
    ('019', 'admin_role_permissions', 'idx_admin_role_permissions_perm_id'),
    ('019', 'admin_profiles', 'idx_admin_profiles_role_active'),
    ('019', 'data_change_history', 'idx_data_change_history_record'),
    ('019', 'data_change_history', 'idx_data_change_history_actor'),
    ('019', 'security_events', 'idx_security_events_status_sev'),
    ('019', 'security_events', 'idx_security_events_user_created'),
    ('020', 'skill_prerequisites', 'idx_skill_prerequisites_skill_id'),
    ('020', 'skill_versions', 'idx_skill_versions_skill_ver'),
    ('020', 'assessment_test_configurations', 'idx_test_config_active_skill_default'),
    ('020', 'assessment_test_configurations', 'idx_test_config_active_skill_role'),
    ('020', 'ai_generation_jobs', 'idx_ai_generation_jobs_status_created'),
    ('020', 'ai_review_queue', 'idx_ai_review_queue_job_status'),
    ('020', 'ai_review_queue', 'idx_ai_review_queue_pending'),
    ('020', 'ai_generation_logs', 'idx_ai_generation_logs_job_created'),
    ('020', 'data_import_jobs', 'idx_data_import_jobs_created')
)
SELECT
  e.migration_num,
  e.table_name,
  e.index_name,
  (i.indexname IS NOT NULL) AS exists_in_db
FROM expected_indexes e
LEFT JOIN pg_indexes i
  ON i.schemaname = 'public'
 AND i.tablename = e.table_name
 AND i.indexname = e.index_name
ORDER BY e.migration_num, e.table_name, e.index_name;

-- ----------------------------------------------------------------------------
-- SECTION 6: FUNCTIONS, OVERLOADS, OWNER, DEFINITION, SECURITY & GRANTS (001–021)
-- ----------------------------------------------------------------------------
WITH expected_functions(migration_num, func_name, identity_args) AS (
  VALUES
    ('001/003', 'update_updated_at_column', ''),
    ('001/008/021', 'get_user_by_email', 'text'),
    ('009', 'soft_delete_career_document', 'uuid, uuid'),
    ('009', 'finalize_career_document_delete', 'uuid, uuid'),
    ('009', 'delete_cover_letter_atomic', 'uuid, uuid'),
    ('009', 'create_career_document_version_atomic', 'uuid, uuid, text, text, text, text, text, integer, text, text'),
    ('010/012', 'start_assessment_attempt_atomic', 'uuid, uuid, uuid, text, integer, integer, integer, uuid[]'),
    ('010', 'save_assessment_answers_atomic', 'uuid, uuid, integer, jsonb'),
    ('010', 'submit_assessment_attempt_atomic', 'uuid, uuid, jsonb, jsonb, integer'),
    ('013', 'increment_otp_attempt_atomic', 'text, uuid, integer'),
    ('016', 'activate_verified_order', 'text, text, uuid, text, integer, text'),
    ('016', 'record_payment_refund', 'text, text, integer'),
    ('019', 'prevent_audit_history_mutation', ''),
    ('019', 'bootstrap_initial_super_admin', 'text')
),
public_procs AS (
  SELECT
    p.oid,
    p.proname,
    oidvectortypes(p.proargtypes) AS args,
    p.proowner,
    p.proacl,
    r.rolname AS function_owner,
    p.prosecdef AS is_security_definer,
    (
      SELECT cfg
      FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS cfg
      WHERE cfg LIKE 'search_path=%'
      LIMIT 1
    ) AS search_path_config,
    p.proconfig AS config_settings,
    CASE
      WHEN p.prokind IN ('f', 'p') THEN pg_get_functiondef(p.oid)
      ELSE NULL
    END AS function_definition
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_roles r ON r.oid = p.proowner
  WHERE n.nspname = 'public'
    AND p.proname IN (SELECT DISTINCT func_name FROM expected_functions)
)
SELECT
  COALESCE(e.migration_num, 'UNEXPECTED') AS migration_num,
  COALESCE(e.func_name, pp.proname) AS func_name,
  COALESCE(e.identity_args, pp.args) AS identity_args,
  CASE
    WHEN e.func_name IS NOT NULL AND pp.oid IS NOT NULL THEN 'EXACT_MATCH'
    WHEN e.func_name IS NOT NULL AND pp.oid IS NULL THEN 'MISSING_EXPECTED'
    ELSE 'UNEXPECTED_OVERLOAD'
  END AS match_status,
  (pp.oid IS NOT NULL) AS exists_in_db,
  pp.oid AS proc_oid,
  pp.function_owner,
  pp.is_security_definer,
  pp.search_path_config,
  pp.config_settings,
  CASE
    WHEN pp.oid IS NOT NULL THEN COALESCE(
      (
        SELECT bool_or(
          acl.grantee = 0
          AND acl.privilege_type = 'EXECUTE'
        )
        FROM aclexplode(
          COALESCE(pp.proacl, acldefault('f', pp.proowner))
        ) AS acl
      ),
      false
    )
    ELSE NULL
  END AS public_can_exec,
  CASE WHEN pp.oid IS NOT NULL THEN has_function_privilege('anon', pp.oid, 'EXECUTE') ELSE NULL END AS anon_can_exec,
  CASE WHEN pp.oid IS NOT NULL THEN has_function_privilege('authenticated', pp.oid, 'EXECUTE') ELSE NULL END AS authenticated_can_exec,
  CASE WHEN pp.oid IS NOT NULL THEN has_function_privilege('service_role', pp.oid, 'EXECUTE') ELSE NULL END AS service_role_can_exec,
  pp.function_definition
FROM expected_functions e
FULL OUTER JOIN public_procs pp
  ON pp.proname = e.func_name
 AND pp.args = e.identity_args
ORDER BY
  COALESCE(e.migration_num, 'ZZZ'),
  COALESCE(e.func_name, pp.proname),
  COALESCE(e.identity_args, pp.args),
  pp.oid;

-- ----------------------------------------------------------------------------
-- SECTION 7: TRIGGERS AUDIT (001–020)
-- ----------------------------------------------------------------------------
WITH expected_triggers(migration_num, table_name, trigger_name) AS (
  VALUES
    ('001/003', 'users', 'update_users_updated_at'),
    ('001', 'resumes', 'update_resumes_updated_at'),
    ('001', 'payments', 'update_payments_updated_at'),
    ('001', 'subscribers', 'update_subscribers_updated_at'),
    ('007', 'career_profiles', 'update_career_profiles_updated_at'),
    ('010', 'skill_categories', 'update_skill_categories_updated_at'),
    ('010', 'skill_catalog', 'update_skill_catalog_updated_at'),
    ('010', 'skill_topics', 'update_skill_topics_updated_at'),
    ('010', 'assessment_questions', 'update_assessment_questions_updated_at'),
    ('010', 'user_skill_requirements', 'update_user_skill_requirements_updated_at'),
    ('010', 'assessment_attempts', 'update_assessment_attempts_updated_at'),
    ('010', 'assessment_responses', 'update_assessment_responses_updated_at'),
    ('012', 'cover_letters', 'update_cover_letters_updated_at'),
    ('012', 'document_folders', 'update_document_folders_updated_at'),
    ('012', 'career_documents', 'update_career_documents_updated_at'),
    ('012', 'job_applications', 'update_job_applications_updated_at'),
    ('012', 'interviews', 'update_interviews_updated_at'),
    ('017', 'professional_domains', 'update_professional_domains_updated_at'),
    ('017', 'professional_roles', 'update_professional_roles_updated_at'),
    ('017', 'role_skill_mappings', 'update_role_skill_mappings_updated_at'),
    ('019', 'data_change_history', 'trg_data_change_history_immutable'),
    ('019', 'security_audit_logs', 'trg_security_audit_logs_immutable'),
    ('019', 'admin_roles', 'update_admin_roles_updated_at'),
    ('019', 'admin_profiles', 'update_admin_profiles_updated_at'),
    ('020', 'assessment_test_configurations', 'update_assessment_test_configurations_updated_at'),
    ('020', 'ai_generation_jobs', 'update_ai_generation_jobs_updated_at'),
    ('020', 'ai_review_queue', 'update_ai_review_queue_updated_at')
)
SELECT
  e.migration_num,
  e.table_name,
  e.trigger_name,
  (t.oid IS NOT NULL) AS exists_in_db,
  t.tgenabled AS trigger_enabled_mode,
  (t.tgtype & 2) <> 0 AS is_before_trigger,
  (t.tgtype & 8) <> 0 AS fires_on_delete,
  (t.tgtype & 16) <> 0 AS fires_on_update,
  p.proname AS trigger_function
FROM expected_triggers e
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = e.table_name
LEFT JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = e.trigger_name AND NOT t.tgisinternal
LEFT JOIN pg_proc p ON p.oid = t.tgfoid
ORDER BY e.migration_num, e.table_name, e.trigger_name;

-- ----------------------------------------------------------------------------
-- SECTION 8: RLS POLICIES, VIEW SECURITY & TABLE GRANTS (001–021)
-- ----------------------------------------------------------------------------
-- 8A. Expected RLS policies on public tables
WITH expected_policies(migration_num, table_name, policy_name) AS (
  VALUES
    ('001', 'users', 'Users can read own data'),
    ('001 (dropped in 013)', 'users', 'Admins can read all users'),
    ('013', 'users', 'Service role manages users'),
    ('001', 'resumes', 'Users can insert own resumes'),
    ('001', 'resumes', 'Users can select own resumes'),
    ('001/013', 'resumes', 'Users can update own resumes'),
    ('001', 'resumes', 'Users can delete own resumes'),
    ('001', 'payments', 'Users can read own payments'),
    ('013', 'payments', 'Service role manages payments'),
    ('001', 'subscribers', 'Anyone can subscribe'),
    ('013', 'subscribers', 'Service role manages subscribers'),
    ('002/003', 'email_verification_tokens', 'Service role can access email verification tokens'),
    ('002/003', 'password_reset_tokens', 'Service role can access password reset tokens'),
    ('004', 'resume_versions', 'Users can select own resume versions'),
    ('004', 'ai_usage_logs', 'Service role manages ai usage logs'),
    ('005', 'cover_letters', 'Service role manages cover letters'),
    ('006', 'document_folders', 'Service role manages document folders'),
    ('006', 'career_documents', 'Service role manages career documents'),
    ('006', 'document_versions', 'Service role manages document versions'),
    ('006', 'career_profiles', 'Service role manages career profiles'),
    ('006', 'job_applications', 'Service role manages job applications'),
    ('006', 'interviews', 'Service role manages interviews'),
    ('006', 'career_activities', 'Service role manages career activities'),
    ('010', 'skill_categories', 'Service role manages skill categories'),
    ('010', 'skill_categories', 'Authenticated users read active skill categories'),
    ('010', 'skill_catalog', 'Service role manages skill catalog'),
    ('010', 'skill_catalog', 'Authenticated users read active skill catalog'),
    ('010', 'skill_topics', 'Service role manages skill topics'),
    ('010', 'skill_topics', 'Authenticated users read active skill topics'),
    ('010', 'assessment_questions', 'Service role manages assessment questions'),
    ('010', 'user_skill_requirements', 'Service role manages user skill requirements'),
    ('010', 'assessment_attempts', 'Service role manages assessment attempts'),
    ('010', 'assessment_attempt_questions', 'Service role manages attempt questions'),
    ('010', 'assessment_responses', 'Service role manages assessment responses'),
    ('010', 'assessment_results', 'Service role manages assessment results'),
    ('013', 'payment_webhook_events', 'Service role manages webhook events'),
    ('013', 'security_audit_logs', 'Service role manages security audit logs'),
    ('016', 'payment_refunds', 'Service role manages payment refunds'),
    ('017', 'professional_domains', 'Service role manages professional domains'),
    ('017', 'professional_roles', 'Service role manages professional roles'),
    ('017', 'role_skill_mappings', 'Service role manages role skill mappings'),
    ('019', 'admin_roles', 'Service role manages admin roles'),
    ('019', 'admin_permissions', 'Service role manages admin permissions'),
    ('019', 'admin_role_permissions', 'Service role manages admin role permissions'),
    ('019', 'admin_profiles', 'Service role manages admin profiles'),
    ('019', 'data_change_history', 'Service role manages data change history'),
    ('019', 'security_events', 'Service role manages security events'),
    ('020', 'skill_prerequisites', 'Service role manages skill prerequisites'),
    ('020', 'skill_versions', 'Service role manages skill versions'),
    ('020', 'assessment_test_configurations', 'Service role manages assessment test configurations'),
    ('020', 'ai_generation_jobs', 'Service role manages ai generation jobs'),
    ('020', 'ai_review_queue', 'Service role manages ai review queue'),
    ('020', 'ai_generation_logs', 'Service role manages ai generation logs'),
    ('020', 'data_import_jobs', 'Service role manages data import jobs')
)
SELECT
  e.migration_num,
  e.table_name,
  e.policy_name,
  (p.policyname IS NOT NULL) AS exists_in_db,
  p.cmd,
  p.roles
FROM expected_policies e
LEFT JOIN pg_policies p
  ON p.schemaname = 'public'
 AND p.tablename = e.table_name
 AND p.policyname = e.policy_name
ORDER BY e.migration_num, e.table_name, e.policy_name;

-- 8B. user_profiles view security_invoker & grants (001/003/008)
SELECT
  c.relname AS view_name,
  (c.oid IS NOT NULL) AS exists_in_db,
  c.reloptions AS view_options,
  CASE WHEN c.oid IS NOT NULL THEN has_table_privilege('anon', c.oid, 'SELECT') ELSE NULL END AS anon_can_select,
  CASE WHEN c.oid IS NOT NULL THEN has_table_privilege('authenticated', c.oid, 'SELECT') ELSE NULL END AS authenticated_can_select,
  CASE WHEN c.oid IS NOT NULL THEN has_table_privilege('service_role', c.oid, 'SELECT') ELSE NULL END AS service_role_can_select
FROM (VALUES ('user_profiles')) AS v(name)
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = v.name AND c.relkind = 'v';

-- 8C. Non-service-role grants on restricted tables (010, 019, 020)
SELECT
  c.relname AS table_name,
  has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
  has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_select,
  has_table_privilege('authenticated', c.oid, 'INSERT') AS auth_insert,
  has_table_privilege('authenticated', c.oid, 'UPDATE') AS auth_update,
  has_table_privilege('authenticated', c.oid, 'DELETE') AS auth_delete
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relname IN (
    'assessment_questions', 'user_skill_requirements', 'assessment_attempts',
    'assessment_attempt_questions', 'assessment_responses', 'assessment_results',
    'payment_webhook_events', 'security_audit_logs', 'payment_refunds',
    'professional_domains', 'professional_roles', 'role_skill_mappings',
    'admin_roles', 'admin_permissions', 'admin_role_permissions', 'admin_profiles',
    'data_change_history', 'security_events',
    'skill_prerequisites', 'skill_versions', 'assessment_test_configurations',
    'ai_generation_jobs', 'ai_review_queue', 'ai_generation_logs', 'data_import_jobs'
  )
ORDER BY c.relname;

-- ----------------------------------------------------------------------------
-- SECTION 9: STORAGE BUCKETS, RLS & POLICIES (004 & 006)
-- ----------------------------------------------------------------------------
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

WITH has_buckets AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = 'storage' AND tablename = 'buckets'
    ) AS ok,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'id'
    ) AS has_id
),
bucket_rows AS (
  SELECT x.row_json::jsonb AS b
  FROM has_buckets h
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING CASE
      WHEN h.ok AND h.has_id THEN query_to_xml(
        'SELECT to_jsonb(b)::text AS row_json FROM storage.buckets b WHERE b.id IN (''avatars'', ''career-documents'')',
        false, false, ''
      )
      ELSE NULL::xml
    END
    COLUMNS row_json TEXT PATH 'row_json'
  ) x
  WHERE h.ok AND h.has_id
),
expected_buckets(migration_num, bucket_id, expected_public) AS (
  VALUES
    ('004', 'avatars', true),
    ('006', 'career-documents', false)
)
SELECT
  eb.migration_num,
  eb.bucket_id,
  (br.b IS NOT NULL) AS exists_in_db,
  (br.b->>'public')::boolean AS is_public,
  eb.expected_public,
  (br.b->>'file_size_limit')::bigint AS file_size_limit,
  br.b->'allowed_mime_types' AS allowed_mime_types
FROM expected_buckets eb
LEFT JOIN bucket_rows br ON br.b->>'id' = eb.bucket_id
ORDER BY eb.migration_num, eb.bucket_id;

SELECT
  tablename,
  policyname,
  cmd,
  roles
FROM pg_policies
WHERE schemaname = 'storage'
ORDER BY tablename, policyname;

-- ----------------------------------------------------------------------------
-- SECTION 10: GUARDED DATA, BACKFILL & SEED STATE CHECKS
-- (Uses query_to_xml gated on information_schema; never fails on missing objects)
-- ----------------------------------------------------------------------------
-- 10A. public.users role & subscription distribution (013 backfill readiness)
WITH has_cols AS (
  SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='role') AS has_role,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='plan') AS has_plan,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='subscription_status') AS has_sub_status,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='entitlement_tier') AS has_ent_tier,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='is_founder_lifetime') AS has_founder
)
SELECT
  x.row_json::jsonb AS users_breakdown
FROM has_cols h
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN h.has_role AND h.has_plan AND h.has_sub_status AND h.has_ent_tier AND h.has_founder THEN
      query_to_xml(
        'SELECT json_build_object(''role'', role, ''plan'', plan, ''subscription_status'', subscription_status, ''entitlement_tier'', entitlement_tier, ''is_founder_lifetime'', is_founder_lifetime, ''cnt'', count(*))::text AS row_json FROM public.users GROUP BY role, plan, subscription_status, entitlement_tier, is_founder_lifetime ORDER BY count(*) DESC',
        false, false, ''
      )
    WHEN h.has_role AND h.has_plan AND h.has_sub_status THEN
      query_to_xml(
        'SELECT json_build_object(''role'', role, ''plan'', plan, ''subscription_status'', subscription_status, ''entitlement_tier'', ''<missing_013>'', ''is_founder_lifetime'', ''<missing_013>'', ''cnt'', count(*))::text AS row_json FROM public.users GROUP BY role, plan, subscription_status ORDER BY count(*) DESC',
        false, false, ''
      )
    ELSE NULL::xml
  END
  COLUMNS row_json TEXT PATH 'row_json'
) x;

-- 10B. public.payments status distribution (013 vs 016 constraint readiness)
WITH has_pay AS (
  SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='payments' AND column_name='status') AS has_status,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='payments' AND column_name='plan_id') AS has_plan_id
)
SELECT
  x.row_json::jsonb AS payments_breakdown
FROM has_pay h
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN h.has_status AND h.has_plan_id THEN
      query_to_xml(
        'SELECT json_build_object(''status'', status, ''has_plan_id'', (plan_id IS NOT NULL), ''cnt'', count(*))::text AS row_json FROM public.payments GROUP BY status, (plan_id IS NOT NULL) ORDER BY count(*) DESC',
        false, false, ''
      )
    WHEN h.has_status THEN
      query_to_xml(
        'SELECT json_build_object(''status'', status, ''has_plan_id'', ''<missing_013_016>'', ''cnt'', count(*))::text AS row_json FROM public.payments GROUP BY status ORDER BY count(*) DESC',
        false, false, ''
      )
    ELSE NULL::xml
  END
  COLUMNS row_json TEXT PATH 'row_json'
) x;

-- 10C. Exact seed counts for 010/011, 017/018, 019 (guarded)
WITH seed_tables(migration_num, tbl, expected_min_rows) AS (
  VALUES
    ('011/018', 'skill_categories', 18),
    ('011/018', 'skill_catalog', 70),
    ('011',     'skill_topics', 143),
    ('011/018', 'assessment_questions', 265),
    ('018',     'professional_domains', 16),
    ('018',     'professional_roles', 25),
    ('018',     'role_skill_mappings', 249),
    ('019',     'admin_roles', 4),
    ('019',     'admin_permissions', 13),
    ('019',     'admin_role_permissions', 33),
    ('019',     'admin_profiles', 0)
),
counts AS (
  SELECT
    st.migration_num,
    st.tbl AS table_name,
    EXISTS (
      SELECT 1 FROM pg_tables pt
      WHERE pt.schemaname = 'public' AND pt.tablename = st.tbl
    ) AS exists_in_db,
    st.expected_min_rows,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM pg_tables pt
        WHERE pt.schemaname = 'public' AND pt.tablename = st.tbl
      ) THEN
        (xpath('/table/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM public.%I', st.tbl), false, false, '')))[1]::text::bigint
      ELSE NULL
    END AS exact_row_count
  FROM seed_tables st
)
SELECT
  migration_num,
  table_name,
  exists_in_db,
  expected_min_rows,
  exact_row_count,
  CASE
    WHEN exact_row_count IS NOT NULL THEN (exact_row_count >= expected_min_rows)
    ELSE NULL
  END AS meets_expected_min_rows,
  CASE
    WHEN NOT exists_in_db THEN 'TABLE_MISSING'
    WHEN exact_row_count >= expected_min_rows THEN 'PASS'
    ELSE 'FAIL'
  END AS seed_status,
  CASE
    WHEN table_name = 'admin_profiles' AND exists_in_db AND COALESCE(exact_row_count, 0) = 0
      THEN 'Zero minimum only verifies table existence; zero rows do not establish successful admin bootstrap'
    WHEN table_name = 'admin_profiles' AND exists_in_db AND exact_row_count > 0
      THEN 'Admin profile(s) present'
    ELSE NULL
  END AS audit_note
FROM counts
ORDER BY migration_num, table_name;

-- 10D. Duplicate version checks for 008 (document_versions) & 012 (resume_versions)
WITH checks(check_name, table_name, required_cols, dup_sql) AS (
  VALUES
    (
      'document_versions_duplicates (008 blocker)',
      'document_versions',
      ARRAY['entity_type', 'entity_id', 'version_number'],
      'SELECT count(*) AS cnt FROM (SELECT 1 FROM public.document_versions GROUP BY entity_type, entity_id, version_number HAVING count(*) > 1) d'
    ),
    (
      'resume_versions_duplicates (012)',
      'resume_versions',
      ARRAY['resume_id', 'version_number'],
      'SELECT count(*) AS cnt FROM (SELECT 1 FROM public.resume_versions GROUP BY resume_id, version_number HAVING count(*) > 1) d'
    )
),
evaluated AS (
  SELECT
    c.check_name,
    (to_regclass('public.' || c.table_name) IS NOT NULL) AS table_exists,
    (
      SELECT count(*) = array_length(c.required_cols, 1)
      FROM information_schema.columns col
      WHERE col.table_schema = 'public'
        AND col.table_name = c.table_name
        AND col.column_name = ANY(c.required_cols)
    ) AS all_columns_exist,
    c.dup_sql
  FROM checks c
)
SELECT
  check_name,
  table_exists,
  all_columns_exist,
  CASE
    WHEN NOT table_exists THEN 'TABLE_MISSING'
    WHEN NOT all_columns_exist THEN 'COLUMNS_MISSING'
    ELSE 'CHECK_COMPLETED'
  END AS check_status,
  CASE
    WHEN table_exists AND all_columns_exist THEN
      (xpath('/table/row/cnt/text()', query_to_xml(dup_sql, false, false, '')))[1]::text::bigint
    ELSE NULL
  END AS duplicate_groups
FROM evaluated;
