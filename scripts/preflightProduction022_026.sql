-- ============================================================================
-- RESUME PRO — PRODUCTION PREFLIGHT SQL SCRIPT (STRICTLY READ-ONLY)
-- Target: Existing Production Supabase PostgreSQL Database
-- Scope:  Pre-flight audit before Migrations 022 through 026
--
-- RESTRICTIONS:
--   - 100% READ-ONLY: Contains ONLY SELECT statements.
--   - Zero DDL, zero DML, zero permission/RLS/storage changes.
--   - Safe to run in Supabase SQL Editor even if some tables/columns do not
--     yet exist (uses pg_catalog/information_schema + guarded query_to_xml).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- SECTION 1: MIGRATION HISTORY INSPECTION (001 - 021)
-- ----------------------------------------------------------------------------

-- 1A. Discover any migration tracking tables in public or supabase_migrations
SELECT
  schemaname,
  tablename,
  tableowner
FROM pg_tables
WHERE schemaname IN ('public', 'supabase_migrations')
  AND tablename ILIKE '%migration%'
ORDER BY schemaname, tablename;

-- 1B. Inspect supabase_migrations.schema_migrations (if present)
--     Identifies applied versions, duplicates, and non-monotonic/out-of-order entries.
WITH has_tbl AS (
  SELECT EXISTS (
    SELECT 1
    FROM pg_tables
    WHERE schemaname = 'supabase_migrations'
      AND tablename = 'schema_migrations'
  ) AS exists_flag
),
raw_rows AS (
  SELECT x.row_json::jsonb AS row_data
  FROM has_tbl h
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING CASE
      WHEN h.exists_flag THEN query_to_xml(
        'SELECT to_jsonb(m)::text AS row_json FROM supabase_migrations.schema_migrations m',
        false, false, ''
      )
      ELSE NULL::xml
    END
    COLUMNS row_json TEXT PATH 'row_json'
  ) x
  WHERE h.exists_flag
),
parsed AS (
  SELECT
    row_data->>'version' AS version,
    row_data->>'name' AS name,
    row_data AS full_row,
    LAG(row_data->>'version') OVER (ORDER BY row_data->>'version') AS prev_version
  FROM raw_rows
)
SELECT
  version,
  name,
  COUNT(*) OVER (PARTITION BY version) AS duplicate_count,
  (version <= prev_version) AS is_out_of_order_or_duplicate,
  full_row
FROM parsed
ORDER BY version;

-- 1C. Infer Migration 001 - 021 Application Status from Actual Schema Objects & Seed Evidence
--     (Do not trust migration history alone; verifies actual DB state without false positives.)
--     Note: Repo has no 014 or 015 files; 013 -> 016 is expected in repo.
WITH seed_evidence AS (
  SELECT
    -- 011 / 018 shared catalog seed row: skill_categories('programming-languages')
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'skill_categories')
      THEN COALESCE((
        SELECT x.row_exists
        FROM LATERAL xmltable(
          '/table/row'
          PASSING query_to_xml(
            'SELECT EXISTS (SELECT 1 FROM public.skill_categories WHERE id = ''59481ba0-f045-49a6-8a82-0aa5b89ea543''::uuid AND slug = ''programming-languages'') AS row_exists',
            false, false, ''
          )
          COLUMNS row_exists BOOLEAN PATH 'row_exists'
        ) x
      ), false)
      ELSE false
    END AS has_011_category_seed,
    -- 011 / 018 shared question seed row: assessment_questions('python-fundamentals' MCQ)
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'assessment_questions')
      THEN COALESCE((
        SELECT x.row_exists
        FROM LATERAL xmltable(
          '/table/row'
          PASSING query_to_xml(
            'SELECT EXISTS (SELECT 1 FROM public.assessment_questions WHERE id = ''4b94c760-adcf-4b10-96ee-998cb7782186''::uuid AND topic_slug = ''python-fundamentals'') AS row_exists',
            false, false, ''
          )
          COLUMNS row_exists BOOLEAN PATH 'row_exists'
        ) x
      ), false)
      ELSE false
    END AS has_011_question_seed,
    -- 018-only domain seed row: professional_domains('software-development')
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'professional_domains')
      THEN COALESCE((
        SELECT x.row_exists
        FROM LATERAL xmltable(
          '/table/row'
          PASSING query_to_xml(
            'SELECT EXISTS (SELECT 1 FROM public.professional_domains WHERE id = ''cc3acf9a-6e5f-4a71-982f-a65fc030ff0c''::uuid AND slug = ''software-development'') AS row_exists',
            false, false, ''
          )
          COLUMNS row_exists BOOLEAN PATH 'row_exists'
        ) x
      ), false)
      ELSE false
    END AS has_018_domain_seed,
    -- 018-only role seed row: professional_roles('software-developer')
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'professional_roles')
      THEN COALESCE((
        SELECT x.row_exists
        FROM LATERAL xmltable(
          '/table/row'
          PASSING query_to_xml(
            'SELECT EXISTS (SELECT 1 FROM public.professional_roles WHERE id = ''bfbb2052-c21d-4944-9d46-2493d7916e5b''::uuid AND slug = ''software-developer'') AS row_exists',
            false, false, ''
          )
          COLUMNS row_exists BOOLEAN PATH 'row_exists'
        ) x
      ), false)
      ELSE false
    END AS has_018_role_seed,
    -- 018-only role_skill_mappings seed row
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'role_skill_mappings')
      THEN COALESCE((
        SELECT x.row_exists
        FROM LATERAL xmltable(
          '/table/row'
          PASSING query_to_xml(
            'SELECT EXISTS (SELECT 1 FROM public.role_skill_mappings WHERE id = ''55f5b245-71bd-4708-a589-2ce9805979fa''::uuid) AS row_exists',
            false, false, ''
          )
          COLUMNS row_exists BOOLEAN PATH 'row_exists'
        ) x
      ), false)
      ELSE false
    END AS has_018_mapping_seed
),
expected_migrations(migration_id, check_type, schema_name, object_name, sub_object) AS (
  VALUES
    ('001', 'table',    'public', 'users',                        NULL),
    ('001', 'table',    'public', 'resumes',                      NULL),
    ('001', 'table',    'public', 'payments',                     NULL),
    ('001', 'table',    'public', 'subscribers',                  NULL),
    ('001', 'function', 'public', 'get_user_by_email',            NULL),
    ('001', 'trigger',  'public', 'users',                        'update_users_updated_at'),
    ('002', 'table',    'public', 'email_verification_tokens',    NULL),
    ('002', 'table',    'public', 'password_reset_tokens',        NULL),
    -- 003 uses CREATE TABLE IF NOT EXISTS public.users (adding last_login/account_status if 001 did not exist);
    -- update_users_updated_at is already created by 001, so 003 cannot be verified via that trigger alone.
    ('003', 'repair_col', 'public', 'users',                      'last_login'),
    ('004', 'table',    'public', 'resume_versions',              NULL),
    ('004', 'table',    'public', 'ai_usage_logs',                NULL),
    ('005', 'table',    'public', 'cover_letters',                NULL),
    ('006', 'table',    'public', 'career_profiles',              NULL),
    ('006', 'table',    'public', 'career_documents',             NULL),
    ('006', 'table',    'public', 'job_applications',             NULL),
    ('006', 'function', 'public', 'update_updated_at_column',     NULL),
    ('007', 'column',   'public', 'career_profiles',              'work_mode'),
    ('008', 'index',    'public', 'document_versions',            'idx_document_versions_entity_unique_ver'),
    ('009', 'column',   'public', 'career_documents',             'deleted_at'),
    ('009', 'function', 'public', 'soft_delete_career_document',  NULL),
    ('010', 'table',    'public', 'skill_catalog',                NULL),
    ('010', 'table',    'public', 'assessment_attempts',          NULL),
    ('010', 'column',   'public', 'career_profiles',              'onboarding_completed_at'),
    ('010', 'function', 'public', 'start_assessment_attempt_atomic', NULL),
    -- 011 seeds skill_categories, skill_catalog, skill_topics, assessment_questions (tables created by 010)
    ('011', 'seed_011', 'public', 'skill_categories',             'programming-languages'),
    ('011', 'seed_011', 'public', 'assessment_questions',         '4b94c760-adcf-4b10-96ee-998cb7782186'),
    ('012', 'index',    'public', 'resume_versions',              'idx_resume_versions_unique_number'),
    ('013', 'table',    'public', 'payment_webhook_events',       NULL),
    ('013', 'table',    'public', 'security_audit_logs',          NULL),
    ('013', 'column',   'public', 'users',                        'entitlement_tier'),
    ('013', 'function', 'public', 'increment_otp_attempt_atomic', NULL),
    ('016', 'table',    'public', 'payment_refunds',              NULL),
    ('016', 'column',   'public', 'users',                        'cancel_at_period_end'),
    ('016', 'function', 'public', 'activate_verified_order',      NULL),
    -- 017 creates taxonomy tables, columns on career_profiles & skill_catalog, and indexes
    ('017', 'table',    'public', 'professional_domains',         NULL),
    ('017', 'table',    'public', 'professional_roles',           NULL),
    ('017', 'table',    'public', 'role_skill_mappings',          NULL),
    ('017', 'column',   'public', 'career_profiles',              'professional_field'),
    ('017', 'column',   'public', 'skill_catalog',                'domain_slug'),
    ('017', 'column',   'public', 'skill_catalog',                'assessment_eligible'),
    ('017', 'column',   'public', 'skill_catalog',                'difficulty_levels'),
    ('017', 'index',    'public', 'skill_catalog',                'idx_skill_catalog_domain_active'),
    -- 018 seeds professional_domains, professional_roles, and role_skill_mappings
    ('018', 'seed_018', 'public', 'professional_domains',         'software-development'),
    ('018', 'seed_018', 'public', 'professional_roles',           'software-developer'),
    ('018', 'seed_018', 'public', 'role_skill_mappings',          '55f5b245-71bd-4708-a589-2ce9805979fa'),
    ('019', 'table',    'public', 'admin_roles',                  NULL),
    ('019', 'table',    'public', 'admin_profiles',               NULL),
    ('019', 'table',    'public', 'data_change_history',          NULL),
    ('019', 'function', 'public', 'prevent_audit_history_mutation', NULL),
    ('019', 'function', 'public', 'bootstrap_initial_super_admin', NULL),
    ('020', 'table',    'public', 'skill_versions',               NULL),
    ('020', 'table',    'public', 'ai_generation_jobs',           NULL),
    ('021', 'function', 'public', 'get_user_by_email',            'SEC_INVOKER_CHECK')
),
evaluated AS (
  SELECT
    e.migration_id,
    e.check_type,
    e.object_name,
    e.sub_object,
    CASE
      WHEN e.check_type = 'table' THEN EXISTS (
        SELECT 1 FROM pg_tables t
        WHERE t.schemaname = e.schema_name AND t.tablename = e.object_name
      )
      WHEN e.check_type IN ('column', 'repair_col') THEN EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = e.schema_name AND c.table_name = e.object_name AND c.column_name = e.sub_object
      )
      WHEN e.check_type = 'index' THEN EXISTS (
        SELECT 1 FROM pg_indexes i
        WHERE i.schemaname = e.schema_name AND i.tablename = e.object_name AND i.indexname = e.sub_object
      )
      WHEN e.check_type = 'trigger' THEN EXISTS (
        SELECT 1 FROM pg_trigger tg
        JOIN pg_class tbl ON tbl.oid = tg.tgrelid
        JOIN pg_namespace n ON n.oid = tbl.relnamespace
        WHERE n.nspname = e.schema_name AND tbl.relname = e.object_name AND tg.tgname = e.sub_object AND NOT tg.tgisinternal
      )
      WHEN e.check_type = 'function' AND e.sub_object IS NULL THEN EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = e.schema_name AND p.proname = e.object_name
      )
      WHEN e.check_type = 'function' AND e.sub_object = 'SEC_INVOKER_CHECK' THEN EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = e.schema_name
          AND p.proname = e.object_name
          AND oidvectortypes(p.proargtypes) = 'text'
          AND p.prosecdef = false
          AND 'search_path=public, pg_temp' = ANY(COALESCE(p.proconfig, ARRAY[]::text[]))
          AND NOT COALESCE((
            SELECT bool_or(acl.grantee = 0 AND acl.privilege_type = 'EXECUTE')
            FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
          ), false)
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
      )
      WHEN e.check_type = 'seed_011' AND e.object_name = 'skill_categories' THEN se.has_011_category_seed
      WHEN e.check_type = 'seed_011' AND e.object_name = 'assessment_questions' THEN se.has_011_question_seed
      WHEN e.check_type = 'seed_018' AND e.object_name = 'professional_domains' THEN se.has_018_domain_seed
      WHEN e.check_type = 'seed_018' AND e.object_name = 'professional_roles' THEN se.has_018_role_seed
      WHEN e.check_type = 'seed_018' AND e.object_name = 'role_skill_mappings' THEN se.has_018_mapping_seed
      ELSE false
    END AS present_in_db,
    se.has_018_domain_seed
  FROM expected_migrations e
  CROSS JOIN seed_evidence se
)
SELECT
  ev.migration_id,
  ev.check_type,
  ev.object_name,
  ev.sub_object,
  ev.present_in_db,
  CASE
    WHEN ev.check_type = 'repair_col' THEN
      CASE WHEN ev.present_in_db THEN 'STRUCTURAL_PRESENCE_ONLY' ELSE 'EXECUTION_UNVERIFIED' END
    WHEN ev.check_type = 'seed_011' THEN
      CASE
        WHEN NOT ev.present_in_db THEN 'EXECUTION_UNVERIFIED'
        WHEN ev.has_018_domain_seed THEN 'STRUCTURAL_PRESENCE_ONLY'
        ELSE 'VERIFIED'
      END
    WHEN ev.check_type = 'seed_018' THEN
      CASE WHEN ev.present_in_db THEN 'VERIFIED' ELSE 'EXECUTION_UNVERIFIED' END
    ELSE
      CASE WHEN ev.present_in_db THEN 'VERIFIED' ELSE 'MISSING' END
  END AS verification_status
FROM evaluated ev
ORDER BY ev.migration_id, ev.check_type, ev.object_name, ev.sub_object;


-- ----------------------------------------------------------------------------
-- SECTION 2: SCHEMA COMPATIBILITY FOR MIGRATIONS 022 - 026
-- ----------------------------------------------------------------------------

-- 2A. Required Prerequisite Tables & Target Tables (Conflict Check)
WITH required_and_target_tables(schema_name, table_name, role_in_022_026) AS (
  VALUES
    ('public',  'users',               'PREREQ (022, 024, 025, 026)'),
    ('public',  'career_profiles',     'PREREQ (023)'),
    ('public',  'resumes',             'PREREQ (023, 024)'),
    ('public',  'payments',            'PREREQ (025)'),
    ('public',  'admin_profiles',      'PREREQ (025)'),
    ('public',  'admin_roles',         'PREREQ (025)'),
    ('public',  'security_audit_logs', 'PREREQ (025)'),
    ('storage', 'buckets',             'PREREQ (026)'),
    ('storage', 'objects',             'INSPECT (026)'),
    ('public',  'resume_usage',        'TARGET (024)'),
    ('public',  'subscription_plans',  'TARGET (024)'),
    ('public',  'user_subscriptions',  'TARGET (024)'),
    ('public',  'payment_requests',    'TARGET (025)'),
    ('public',  'payment_approvals',   'TARGET (025)'),
    ('public',  'notifications',       'TARGET (026)')
)
SELECT
  r.role_in_022_026,
  r.schema_name,
  r.table_name,
  (c.oid IS NOT NULL) AS exists_in_db,
  COALESCE(c.relrowsecurity, false) AS rls_enabled,
  COALESCE(c.relforcerowsecurity, false) AS rls_forced
FROM required_and_target_tables r
LEFT JOIN pg_namespace n ON n.nspname = r.schema_name
LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = r.table_name AND c.relkind = 'r'
ORDER BY r.role_in_022_026, r.schema_name, r.table_name;

-- 2B. Required Prerequisite Columns & Data Types (and 022/023 Target Columns)
WITH required_cols(schema_name, table_name, column_name, expected_type, purpose) AS (
  VALUES
    -- users
    ('public', 'users', 'id',                      'uuid',                     'PREREQ FK (024,025,026)'),
    ('public', 'users', 'role',                    'text',                     'PREREQ RPC (025)'),
    ('public', 'users', 'account_status',          'text',                     'PREREQ RPC (025)'),
    ('public', 'users', 'email_verified',          'boolean',                  'PREREQ RPC (025)'),
    ('public', 'users', 'plan',                    'text',                     'PREREQ RPC (025)'),
    ('public', 'users', 'entitlement_tier',        'text',                     'PREREQ RPC (025)'),
    ('public', 'users', 'is_founder_lifetime',     'boolean',                  'PREREQ (013/025)'),
    ('public', 'users', 'subscription_status',     'text',                     'PREREQ RPC (025)'),
    ('public', 'users', 'subscription_start_date', 'timestamp with time zone', 'PREREQ RPC (025)'),
    ('public', 'users', 'subscription_end_date',   'timestamp with time zone', 'PREREQ RPC (025)'),
    ('public', 'users', 'cancel_at_period_end',    'boolean',                  'PREREQ RPC (025)'),
    ('public', 'users', 'subscription_cancelled_at','timestamp with time zone','PREREQ RPC (025)'),
    ('public', 'users', 'updated_at',              'timestamp with time zone', 'PREREQ RPC (025)'),
    ('public', 'users', 'last_login',              'timestamp with time zone', 'TARGET (022)'),
    -- career_profiles
    ('public', 'career_profiles', 'user_id',                'uuid',                     'PREREQ (022,023)'),
    ('public', 'career_profiles', 'onboarding_completed_at','timestamp with time zone', 'PREREQ (023 backfill)'),
    ('public', 'career_profiles', 'user_category',          'text',                     'TARGET (023)'),
    ('public', 'career_profiles', 'onboarding_status',      'text',                     'TARGET (023)'),
    ('public', 'career_profiles', 'onboarding_step',        'integer',                  'TARGET (023)'),
    ('public', 'career_profiles', 'onboarding_answers',     'jsonb',                    'TARGET (023)'),
    ('public', 'career_profiles', 'recommended_level',      'text',                     'TARGET (023)'),
    ('public', 'career_profiles', 'recommended_format',     'text',                     'TARGET (023)'),
    -- resumes
    ('public', 'resumes', 'id',            'uuid',                     'PREREQ (023,024)'),
    ('public', 'resumes', 'user_id',       'uuid',                     'PREREQ (023 idx, 024 backfill)'),
    ('public', 'resumes', 'created_at',    'timestamp with time zone', 'PREREQ (024 backfill)'),
    ('public', 'resumes', 'deleted_at',    'timestamp with time zone', 'PREREQ (023 partial idx)'),
    ('public', 'resumes', 'resume_level',  'text',                     'TARGET (023)'),
    ('public', 'resumes', 'resume_format', 'text',                     'TARGET (023)'),
    ('public', 'resumes', 'user_category', 'text',                     'TARGET (023)'),
    -- payments, admin_profiles, admin_roles, security_audit_logs
    ('public', 'payments',            'id',            'uuid',    'PREREQ FK (025)'),
    ('public', 'payments',            'status',        'text',    'PREREQ (025/013)'),
    ('public', 'admin_profiles',      'user_id',       'uuid',    'PREREQ RPC (025)'),
    ('public', 'admin_profiles',      'is_active',     'boolean', 'PREREQ RPC (025)'),
    ('public', 'admin_profiles',      'admin_role_id', 'uuid',    'PREREQ RPC (025)'),
    ('public', 'admin_roles',         'id',            'uuid',    'PREREQ RPC (025)'),
    ('public', 'admin_roles',         'slug',          'text',    'PREREQ RPC (025)'),
    ('public', 'admin_roles',         'name',          'text',    'PREREQ (019/025)'),
    ('public', 'security_audit_logs', 'user_id',       'uuid',    'PREREQ RPC (025)'),
    ('public', 'security_audit_logs', 'actor_id',      'uuid',    'PREREQ RPC (025)'),
    ('public', 'security_audit_logs', 'event_type',    'text',    'PREREQ RPC (025)'),
    ('public', 'security_audit_logs', 'status',        'text',    'PREREQ RPC (025)'),
    ('public', 'security_audit_logs', 'metadata',      'jsonb',   'PREREQ RPC (025)')
)
SELECT
  rc.purpose,
  rc.table_name,
  rc.column_name,
  (c.column_name IS NOT NULL) AS exists_in_db,
  rc.expected_type,
  c.data_type AS actual_type,
  c.is_nullable,
  c.column_default,
  (c.data_type IS NOT NULL AND c.data_type <> rc.expected_type) AS type_conflict
FROM required_cols rc
LEFT JOIN information_schema.columns c
  ON c.table_schema = rc.schema_name
 AND c.table_name = rc.table_name
 AND c.column_name = rc.column_name
ORDER BY rc.table_name, rc.purpose, rc.column_name;

-- 2B-bis. Individual Missing Prerequisite Columns Report (pg_catalog + information_schema)
--         Reports each missing prerequisite table/column individually without aborting.
WITH prereq_cols(schema_name, table_name, column_name, required_for) AS (
  VALUES
    ('public',  'users',           'id',                      '024, 025, 026'),
    ('public',  'users',           'role',                    '025'),
    ('public',  'users',           'account_status',          '025'),
    ('public',  'users',           'email_verified',          '025'),
    ('public',  'users',           'plan',                    '025 / Preflight 3C'),
    ('public',  'users',           'entitlement_tier',        '025 / Preflight 3C'),
    ('public',  'users',           'is_founder_lifetime',     '013 / Preflight 3C'),
    ('public',  'users',           'subscription_status',     '025 / Preflight 3C'),
    ('public',  'users',           'subscription_start_date', '025'),
    ('public',  'users',           'subscription_end_date',   '025 / Preflight 3C'),
    ('public',  'users',           'cancel_at_period_end',    '025'),
    ('public',  'users',           'subscription_cancelled_at','025'),
    ('public',  'users',           'updated_at',              '025'),
    ('public',  'career_profiles', 'user_id',                 '022, 023'),
    ('public',  'career_profiles', 'onboarding_completed_at', '023 / Preflight 3A'),
    ('public',  'resumes',         'id',                      '023, 024'),
    ('public',  'resumes',         'user_id',                 '023, 024 / Preflight 3B'),
    ('public',  'resumes',         'created_at',              '024'),
    ('public',  'resumes',         'deleted_at',              '023 / Preflight 3B'),
    ('public',  'payments',        'id',                      '025'),
    ('public',  'payments',        'status',                  '013 / Preflight 3E'),
    ('public',  'admin_profiles',  'user_id',                 '025'),
    ('public',  'admin_profiles',  'is_active',               '025'),
    ('public',  'admin_profiles',  'admin_role_id',           '025'),
    ('public',  'admin_roles',     'id',                      '025'),
    ('public',  'admin_roles',     'slug',                    '025 / Preflight 3E'),
    ('public',  'admin_roles',     'name',                    '019 / Preflight 3E'),
    ('public',  'security_audit_logs', 'user_id',             '025'),
    ('public',  'security_audit_logs', 'actor_id',            '025'),
    ('public',  'security_audit_logs', 'event_type',          '025'),
    ('public',  'security_audit_logs', 'status',              '025'),
    ('public',  'security_audit_logs', 'metadata',            '025'),
    ('storage', 'buckets',         'id',                      '026 / Preflight 4A'),
    ('storage', 'buckets',         'name',                    'Preflight 4A'),
    ('storage', 'buckets',         'public',                  '026 / Preflight 4A'),
    ('storage', 'buckets',         'file_size_limit',         '026 / Preflight 4A'),
    ('storage', 'buckets',         'allowed_mime_types',      '026 / Preflight 4A'),
    ('storage', 'objects',         'bucket_id',               'Preflight 4B'),
    ('storage', 'objects',         'metadata',                'Preflight 4B')
)
SELECT
  pc.schema_name,
  pc.table_name,
  pc.column_name,
  pc.required_for,
  (cls.oid IS NOT NULL) AS table_exists,
  (att.attname IS NOT NULL OR ic.column_name IS NOT NULL) AS column_exists,
  CASE
    WHEN cls.oid IS NULL THEN 'MISSING_PREREQ_TABLE'
    WHEN att.attname IS NULL AND ic.column_name IS NULL THEN 'MISSING_PREREQ_COLUMN'
    ELSE 'OK'
  END AS prereq_status
FROM prereq_cols pc
LEFT JOIN pg_namespace ns ON ns.nspname = pc.schema_name
LEFT JOIN pg_class cls ON cls.relnamespace = ns.oid AND cls.relname = pc.table_name AND cls.relkind = 'r'
LEFT JOIN pg_attribute att ON att.attrelid = cls.oid AND att.attname = pc.column_name AND att.attnum > 0 AND NOT att.attisdropped
LEFT JOIN information_schema.columns ic ON ic.table_schema = pc.schema_name AND ic.table_name = pc.table_name AND ic.column_name = pc.column_name
WHERE cls.oid IS NULL OR (att.attname IS NULL AND ic.column_name IS NULL)
ORDER BY pc.schema_name, pc.table_name, pc.column_name;

-- 2C. Constraints on Prerequisite & Target Tables (PK, UNIQUE, CHECK, FK)
SELECT
  cl.relname AS table_name,
  con.conname AS constraint_name,
  CASE con.contype
    WHEN 'p' THEN 'PRIMARY KEY'
    WHEN 'u' THEN 'UNIQUE'
    WHEN 'c' THEN 'CHECK'
    WHEN 'f' THEN 'FOREIGN KEY'
    ELSE con.contype::text
  END AS constraint_type,
  pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class cl ON cl.oid = con.conrelid
JOIN pg_namespace n ON n.oid = cl.relnamespace
WHERE n.nspname = 'public'
  AND cl.relname IN (
    'users', 'career_profiles', 'resumes', 'payments',
    'admin_profiles', 'admin_roles', 'security_audit_logs',
    'resume_usage', 'subscription_plans', 'user_subscriptions',
    'payment_requests', 'payment_approvals', 'notifications'
  )
ORDER BY cl.relname, con.contype, con.conname;

-- 2D. Existing Indexes on Affected Tables (checks idx_career_profiles_user_id for 022, idx_resumes_user_level for 023)
SELECT
  tablename,
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN (
    'users', 'career_profiles', 'resumes', 'payments',
    'resume_usage', 'subscription_plans', 'user_subscriptions',
    'payment_requests', 'payment_approvals', 'notifications'
  )
ORDER BY tablename, indexname;

-- 2E. Existing Triggers on Affected Tables & Functions They Call
SELECT
  c.relname AS table_name,
  t.tgname AS trigger_name,
  pg_get_triggerdef(t.oid) AS trigger_definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname IN (
    'users', 'career_profiles', 'resumes', 'payments',
    'admin_profiles', 'admin_roles', 'data_change_history', 'security_audit_logs',
    'resume_usage', 'subscription_plans', 'user_subscriptions',
    'payment_requests', 'payment_approvals', 'notifications'
  )
ORDER BY c.relname, t.tgname;

-- 2F. Functions, Signatures, Security Definer, Search Path, and Return Types
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  pg_get_function_result(p.oid) AS return_type,
  pg_get_userbyid(p.proowner) AS owner_role,
  p.prosecdef AS is_security_definer,
  p.proconfig AS function_config
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'update_updated_at_column',
    'prevent_audit_history_mutation',
    'bootstrap_initial_super_admin',
    'get_user_by_email',
    'approve_payment_request',
    'reject_payment_request',
    'activate_verified_order',
    'record_payment_refund',
    'increment_otp_attempt_atomic'
  )
ORDER BY p.proname, identity_args;

-- 2G. Function Execute Privileges
SELECT
  specific_name,
  routine_name,
  grantee,
  privilege_type
FROM information_schema.routine_privileges
WHERE specific_schema = 'public'
  AND routine_name IN (
    'update_updated_at_column',
    'prevent_audit_history_mutation',
    'bootstrap_initial_super_admin',
    'get_user_by_email',
    'approve_payment_request',
    'reject_payment_request'
  )
ORDER BY routine_name, grantee, privilege_type;

-- 2H. RLS Policies on Prerequisite & Target Tables (public schema)
SELECT
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'users', 'career_profiles', 'resumes', 'payments',
    'admin_profiles', 'admin_roles', 'security_audit_logs',
    'resume_usage', 'subscription_plans', 'user_subscriptions',
    'payment_requests', 'payment_approvals', 'notifications'
  )
ORDER BY tablename, policyname;

-- 2I. Table Grants for PUBLIC, anon, authenticated, service_role
SELECT
  table_name,
  grantee,
  privilege_type
FROM information_schema.table_privileges
WHERE table_schema = 'public'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')
  AND table_name IN (
    'users', 'career_profiles', 'resumes', 'payments',
    'admin_profiles', 'admin_roles', 'security_audit_logs',
    'resume_usage', 'subscription_plans', 'user_subscriptions',
    'payment_requests', 'payment_approvals', 'notifications'
  )
ORDER BY table_name, grantee, privilege_type;

-- 2J. Required Extensions & Database Roles
SELECT
  e.extname,
  e.extversion,
  n.nspname AS ext_schema
FROM pg_extension e
JOIN pg_namespace n ON n.oid = e.extnamespace
WHERE e.extname IN ('pgcrypto', 'uuid-ossp')
ORDER BY e.extname;

SELECT rolname, rolsuper, rolcanlogin
FROM pg_roles
WHERE rolname IN ('postgres', 'anon', 'authenticated', 'service_role', 'supabase_admin')
ORDER BY rolname;


-- ----------------------------------------------------------------------------
-- SECTION 3: DATA PRESERVATION & IMPACT ASSESSMENT
-- ----------------------------------------------------------------------------

-- 3A. Migration 023 Impact: career_profiles onboarding_status backfill count
--     Safely handles missing table/columns and reports missing prerequisites explicitly.
WITH col_state AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'career_profiles' AND c.relkind = 'r'
    ) AS has_table,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'career_profiles' AND column_name = 'onboarding_completed_at'
    ) AS has_completed_at,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'career_profiles' AND column_name = 'onboarding_status'
    ) AS has_status
)
SELECT
  'OK'::text AS check_status,
  x.total_career_profiles,
  x.completed_at_not_null,
  x.would_update_to_completed,
  x.remaining_not_started
FROM col_state cs
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN cs.has_table AND cs.has_completed_at AND cs.has_status THEN query_to_xml(
      'SELECT COUNT(*)::bigint AS total_career_profiles, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NOT NULL)::bigint AS completed_at_not_null, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NOT NULL AND onboarding_status = ''not_started'')::bigint AS would_update_to_completed, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NULL AND onboarding_status = ''not_started'')::bigint AS remaining_not_started ' ||
      'FROM public.career_profiles',
      false, false, ''
    )
    WHEN cs.has_table AND cs.has_completed_at AND NOT cs.has_status THEN query_to_xml(
      'SELECT COUNT(*)::bigint AS total_career_profiles, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NOT NULL)::bigint AS completed_at_not_null, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NOT NULL)::bigint AS would_update_to_completed, ' ||
      'COUNT(*) FILTER (WHERE onboarding_completed_at IS NULL)::bigint AS remaining_not_started ' ||
      'FROM public.career_profiles',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    total_career_profiles BIGINT PATH 'total_career_profiles',
    completed_at_not_null BIGINT PATH 'completed_at_not_null',
    would_update_to_completed BIGINT PATH 'would_update_to_completed',
    remaining_not_started BIGINT PATH 'remaining_not_started'
) x
WHERE cs.has_table AND cs.has_completed_at
UNION ALL
SELECT
  CASE
    WHEN NOT cs.has_table THEN 'MISSING_PREREQ_TABLE: public.career_profiles'
    ELSE 'MISSING_PREREQ_COLUMN: public.career_profiles.onboarding_completed_at'
  END AS check_status,
  NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint
FROM col_state cs
WHERE NOT (cs.has_table AND cs.has_completed_at);

-- 3B. Migration 024 Impact: Expected resume_usage backfill summary
--     Guards public.resumes.user_id and public.resumes.deleted_at via pg_catalog/information_schema.
WITH tbl_state AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'resumes' AND c.relkind = 'r'
    ) AS has_resumes,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'resumes' AND column_name = 'user_id'
    ) AS has_user_id,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'resumes' AND column_name = 'deleted_at'
    ) AS has_deleted_at,
    EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'resume_usage'
    ) AS has_resume_usage
)
SELECT
  CASE
    WHEN ts.has_deleted_at THEN 'OK'
    ELSE 'PARTIAL: missing public.resumes.deleted_at'
  END AS check_status,
  x.distinct_users_with_resumes,
  x.total_resume_rows,
  x.active_resume_rows,
  x.soft_deleted_resume_rows,
  x.users_with_over_3_resumes,
  x.max_resumes_single_user,
  ts.has_resume_usage AS resume_usage_table_already_exists
FROM tbl_state ts
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN ts.has_resumes AND ts.has_user_id AND ts.has_deleted_at THEN query_to_xml(
      'WITH per_user AS (' ||
      '  SELECT user_id, COUNT(*)::bigint AS total_cnt, ' ||
      '         COUNT(*) FILTER (WHERE deleted_at IS NULL)::bigint AS active_cnt, ' ||
      '         COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::bigint AS deleted_cnt ' ||
      '  FROM public.resumes GROUP BY user_id' ||
      ') ' ||
      'SELECT COUNT(*)::bigint AS distinct_users_with_resumes, ' ||
      'COALESCE(SUM(total_cnt), 0)::bigint AS total_resume_rows, ' ||
      'COALESCE(SUM(active_cnt), 0)::bigint AS active_resume_rows, ' ||
      'COALESCE(SUM(deleted_cnt), 0)::bigint AS soft_deleted_resume_rows, ' ||
      'COUNT(*) FILTER (WHERE total_cnt > 3)::bigint AS users_with_over_3_resumes, ' ||
      'COALESCE(MAX(total_cnt), 0)::bigint AS max_resumes_single_user ' ||
      'FROM per_user',
      false, false, ''
    )
    WHEN ts.has_resumes AND ts.has_user_id AND NOT ts.has_deleted_at THEN query_to_xml(
      'WITH per_user AS (' ||
      '  SELECT user_id, COUNT(*)::bigint AS total_cnt ' ||
      '  FROM public.resumes GROUP BY user_id' ||
      ') ' ||
      'SELECT COUNT(*)::bigint AS distinct_users_with_resumes, ' ||
      'COALESCE(SUM(total_cnt), 0)::bigint AS total_resume_rows, ' ||
      'NULL::bigint AS active_resume_rows, ' ||
      'NULL::bigint AS soft_deleted_resume_rows, ' ||
      'COUNT(*) FILTER (WHERE total_cnt > 3)::bigint AS users_with_over_3_resumes, ' ||
      'COALESCE(MAX(total_cnt), 0)::bigint AS max_resumes_single_user ' ||
      'FROM per_user',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    distinct_users_with_resumes BIGINT PATH 'distinct_users_with_resumes',
    total_resume_rows BIGINT PATH 'total_resume_rows',
    active_resume_rows BIGINT PATH 'active_resume_rows',
    soft_deleted_resume_rows BIGINT PATH 'soft_deleted_resume_rows',
    users_with_over_3_resumes BIGINT PATH 'users_with_over_3_resumes',
    max_resumes_single_user BIGINT PATH 'max_resumes_single_user'
) x
WHERE ts.has_resumes AND ts.has_user_id
UNION ALL
SELECT
  CASE
    WHEN NOT ts.has_resumes THEN 'MISSING_PREREQ_TABLE: public.resumes'
    ELSE 'MISSING_PREREQ_COLUMN: public.resumes.user_id'
  END AS check_status,
  NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, ts.has_resume_usage
FROM tbl_state ts
WHERE NOT (ts.has_resumes AND ts.has_user_id);

-- 3C. Existing Users Subscription & Entitlement Distribution (Conflict Check)
--     Guards every optional column on public.users via pg_catalog/information_schema
--     so missing columns are reported individually instead of raising 42703.
WITH user_col_state AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'users' AND c.relkind = 'r'
    ) AS has_users,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'plan'
    ) AS has_plan,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'entitlement_tier'
    ) AS has_entitlement_tier,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'subscription_status'
    ) AS has_subscription_status,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'is_founder_lifetime'
    ) AS has_is_founder_lifetime,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'subscription_end_date'
    ) AS has_subscription_end_date
)
SELECT
  COALESCE(
    NULLIF(
      CONCAT_WS(', ',
        CASE WHEN NOT ucs.has_plan THEN 'plan' END,
        CASE WHEN NOT ucs.has_entitlement_tier THEN 'entitlement_tier' END,
        CASE WHEN NOT ucs.has_subscription_status THEN 'subscription_status' END,
        CASE WHEN NOT ucs.has_is_founder_lifetime THEN 'is_founder_lifetime' END,
        CASE WHEN NOT ucs.has_subscription_end_date THEN 'subscription_end_date' END
      ),
      ''
    ),
    'NONE'
  ) AS missing_columns,
  x.plan,
  x.entitlement_tier,
  x.subscription_status,
  x.is_founder_lifetime,
  x.user_count,
  x.with_future_end_date
FROM user_col_state ucs
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN ucs.has_users THEN query_to_xml(
      'SELECT ' ||
      CASE WHEN ucs.has_plan THEN 'COALESCE(plan::text, ''<NULL>'')' ELSE '''<MISSING_COLUMN: plan>''::text' END || ' AS plan, ' ||
      CASE WHEN ucs.has_entitlement_tier THEN 'COALESCE(entitlement_tier::text, ''<NULL>'')' ELSE '''<MISSING_COLUMN: entitlement_tier>''::text' END || ' AS entitlement_tier, ' ||
      CASE WHEN ucs.has_subscription_status THEN 'COALESCE(subscription_status::text, ''<NULL>'')' ELSE '''<MISSING_COLUMN: subscription_status>''::text' END || ' AS subscription_status, ' ||
      CASE WHEN ucs.has_is_founder_lifetime THEN 'COALESCE(is_founder_lifetime, false)' ELSE 'NULL::boolean' END || ' AS is_founder_lifetime, ' ||
      'COUNT(*)::bigint AS user_count, ' ||
      CASE WHEN ucs.has_subscription_end_date THEN 'COUNT(*) FILTER (WHERE subscription_end_date > NOW())::bigint' ELSE 'NULL::bigint' END || ' AS with_future_end_date ' ||
      'FROM public.users ' ||
      'GROUP BY 1, 2, 3, 4 ' ||
      'ORDER BY user_count DESC',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    plan TEXT PATH 'plan',
    entitlement_tier TEXT PATH 'entitlement_tier',
    subscription_status TEXT PATH 'subscription_status',
    is_founder_lifetime BOOLEAN PATH 'is_founder_lifetime',
    user_count BIGINT PATH 'user_count',
    with_future_end_date BIGINT PATH 'with_future_end_date'
) x
WHERE ucs.has_users
UNION ALL
SELECT
  'MISSING_PREREQ_TABLE: public.users' AS missing_columns,
  NULL::text, NULL::text, NULL::text, NULL::boolean, NULL::bigint, NULL::bigint
FROM user_col_state ucs
WHERE NOT ucs.has_users;

-- 3D. Existing subscription_plans & user_subscriptions (if tables already exist)
WITH tbl AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'subscription_plans') AS has_plans,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'id') AS has_id,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'name') AS has_name,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'db_plan') AS has_db_plan,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'billing_cycle') AS has_billing_cycle,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'duration_days') AS has_duration_days,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'price_minor') AS has_price_minor,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'currency') AS has_currency,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'subscription_plans' AND column_name = 'is_active') AS has_is_active
)
SELECT x.id, x.name, x.db_plan, x.billing_cycle, x.duration_days, x.price_minor, x.currency, x.is_active
FROM tbl t
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN t.has_plans THEN query_to_xml(
      'SELECT ' ||
      CASE WHEN t.has_id THEN 'id::text' ELSE '''<MISSING_COLUMN: id>''::text' END || ' AS id, ' ||
      CASE WHEN t.has_name THEN 'name::text' ELSE '''<MISSING_COLUMN: name>''::text' END || ' AS name, ' ||
      CASE WHEN t.has_db_plan THEN 'db_plan::text' ELSE '''<MISSING_COLUMN: db_plan>''::text' END || ' AS db_plan, ' ||
      CASE WHEN t.has_billing_cycle THEN 'billing_cycle::text' ELSE '''<MISSING_COLUMN: billing_cycle>''::text' END || ' AS billing_cycle, ' ||
      CASE WHEN t.has_duration_days THEN 'duration_days::int' ELSE 'NULL::int' END || ' AS duration_days, ' ||
      CASE WHEN t.has_price_minor THEN 'price_minor::bigint' ELSE 'NULL::bigint' END || ' AS price_minor, ' ||
      CASE WHEN t.has_currency THEN 'currency::text' ELSE '''<MISSING_COLUMN: currency>''::text' END || ' AS currency, ' ||
      CASE WHEN t.has_is_active THEN 'is_active::boolean' ELSE 'NULL::boolean' END || ' AS is_active ' ||
      'FROM public.subscription_plans ORDER BY 1',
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
    is_active BOOLEAN PATH 'is_active'
) x
WHERE t.has_plans;

WITH tbl AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_subscriptions') AS has_subs,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_subscriptions' AND column_name = 'plan_id') AS has_plan_id,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_subscriptions' AND column_name = 'source') AS has_source,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_subscriptions' AND column_name = 'status') AS has_status
)
SELECT x.plan_id, x.source, x.status, x.sub_count
FROM tbl t
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN t.has_subs THEN query_to_xml(
      'SELECT ' ||
      CASE WHEN t.has_plan_id THEN 'plan_id::text' ELSE '''<MISSING_COLUMN: plan_id>''::text' END || ' AS plan_id, ' ||
      CASE WHEN t.has_source THEN 'source::text' ELSE '''<MISSING_COLUMN: source>''::text' END || ' AS source, ' ||
      CASE WHEN t.has_status THEN 'status::text' ELSE '''<MISSING_COLUMN: status>''::text' END || ' AS status, ' ||
      'COUNT(*)::bigint AS sub_count FROM public.user_subscriptions GROUP BY 1, 2, 3 ORDER BY 1, 2, 3',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    plan_id TEXT PATH 'plan_id',
    source TEXT PATH 'source',
    status TEXT PATH 'status',
    sub_count BIGINT PATH 'sub_count'
) x
WHERE t.has_subs;

-- 3E. Existing payments & admin_profiles/admin_roles readiness
WITH tbl AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'payments') AS has_payments,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'status') AS has_status
)
SELECT
  'OK'::text AS check_status,
  x.status,
  x.payment_count
FROM tbl t
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN t.has_payments AND t.has_status THEN query_to_xml(
      'SELECT COALESCE(status::text, ''<NULL>'') AS status, COUNT(*)::bigint AS payment_count FROM public.payments GROUP BY 1 ORDER BY 2 DESC',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS status TEXT PATH 'status', payment_count BIGINT PATH 'payment_count'
) x
WHERE t.has_payments AND t.has_status
UNION ALL
SELECT
  CASE
    WHEN NOT t.has_payments THEN 'MISSING_PREREQ_TABLE: public.payments'
    ELSE 'MISSING_PREREQ_COLUMN: public.payments.status'
  END AS check_status,
  NULL::text, NULL::bigint
FROM tbl t
WHERE NOT (t.has_payments AND t.has_status);

WITH tbl AS (
  SELECT
    EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'admin_roles') AS has_admin_roles,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'admin_roles' AND column_name = 'slug') AS has_slug,
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'admin_roles' AND column_name = 'name') AS has_name
)
SELECT
  CASE
    WHEN t.has_slug AND t.has_name THEN 'OK'
    ELSE CONCAT_WS(', ',
      CASE WHEN NOT t.has_slug THEN 'MISSING_COLUMN: admin_roles.slug' END,
      CASE WHEN NOT t.has_name THEN 'MISSING_COLUMN: admin_roles.name' END
    )
  END AS check_status,
  x.slug,
  x.name
FROM tbl t
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN t.has_admin_roles THEN query_to_xml(
      'SELECT ' ||
      CASE WHEN t.has_slug THEN 'slug::text' ELSE '''<MISSING_COLUMN: slug>''::text' END || ' AS slug, ' ||
      CASE WHEN t.has_name THEN 'name::text' ELSE '''<MISSING_COLUMN: name>''::text' END || ' AS name ' ||
      'FROM public.admin_roles ORDER BY 1',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS slug TEXT PATH 'slug', name TEXT PATH 'name'
) x
WHERE t.has_admin_roles
UNION ALL
SELECT
  'MISSING_PREREQ_TABLE: public.admin_roles' AS check_status,
  NULL::text, NULL::text
FROM tbl t
WHERE NOT t.has_admin_roles;


-- ----------------------------------------------------------------------------
-- SECTION 4: SUPABASE STORAGE INSPECTION (READ-ONLY)
-- ----------------------------------------------------------------------------

-- 4A. Current Bucket Settings vs Migration 026 Target Settings
WITH has_storage AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = 'storage' AND tablename = 'buckets'
    ) AS has_buckets,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'id'
    ) AS has_id,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'name'
    ) AS has_name,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'public'
    ) AS has_public,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit'
    ) AS has_size_limit,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types'
    ) AS has_mime_types
),
target_buckets(id, target_public, target_size_limit, target_mime_types) AS (
  VALUES
    ('avatars',          true,  2097152::bigint,  ARRAY['image/jpeg', 'image/png', 'image/webp']),
    ('career-documents', false, 10485760::bigint, ARRAY['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain', 'text/markdown', 'image/jpeg', 'image/png', 'image/webp']),
    ('payment-proofs',   false, 5242880::bigint,  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
),
current_buckets AS (
  SELECT
    x.id,
    x.name,
    x.is_public,
    x.file_size_limit,
    x.allowed_mime_types
  FROM has_storage hs
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING CASE
      WHEN hs.has_buckets AND hs.has_id THEN query_to_xml(
        'SELECT id::text AS id, ' ||
        CASE WHEN hs.has_name THEN 'name::text' ELSE 'NULL::text' END || ' AS name, ' ||
        CASE WHEN hs.has_public THEN 'public::boolean' ELSE 'NULL::boolean' END || ' AS is_public, ' ||
        CASE WHEN hs.has_size_limit THEN 'file_size_limit::bigint' ELSE 'NULL::bigint' END || ' AS file_size_limit, ' ||
        CASE WHEN hs.has_mime_types THEN 'COALESCE(array_to_string(allowed_mime_types, '',''), '''')' ELSE '''''::text' END || ' AS allowed_mime_types ' ||
        'FROM storage.buckets',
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
  WHERE hs.has_buckets AND hs.has_id
)
SELECT
  COALESCE(t.id, c.id) AS bucket_id,
  (c.id IS NOT NULL) AS exists_currently,
  c.is_public AS current_public,
  t.target_public AS m026_public,
  (c.id IS NOT NULL AND c.is_public IS DISTINCT FROM t.target_public) AS public_would_change,
  c.file_size_limit AS current_size_limit,
  t.target_size_limit AS m026_size_limit,
  (c.id IS NOT NULL AND c.file_size_limit IS DISTINCT FROM t.target_size_limit) AS size_limit_would_change,
  string_to_array(NULLIF(c.allowed_mime_types, ''), ',') AS current_mime_types,
  t.target_mime_types AS m026_mime_types,
  (c.id IS NOT NULL AND string_to_array(NULLIF(c.allowed_mime_types, ''), ',') IS DISTINCT FROM t.target_mime_types) AS mime_types_would_change
FROM target_buckets t
FULL OUTER JOIN current_buckets c ON c.id = t.id
ORDER BY bucket_id;

-- 4B. Existing Storage Object Counts & Total Bytes per Bucket
WITH has_obj AS (
  SELECT
    EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = 'storage' AND tablename = 'objects'
    ) AS ok,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'objects' AND column_name = 'bucket_id'
    ) AS has_bucket_id,
    EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'storage' AND table_name = 'objects' AND column_name = 'metadata'
    ) AS has_metadata
)
SELECT
  CASE
    WHEN ho.ok AND ho.has_bucket_id AND ho.has_metadata THEN 'OK'
    ELSE 'PARTIAL: missing storage.objects.metadata'
  END AS check_status,
  x.bucket_id,
  x.object_count,
  x.total_bytes
FROM has_obj ho
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING CASE
    WHEN ho.ok AND ho.has_bucket_id THEN query_to_xml(
      'SELECT bucket_id, COUNT(*)::bigint AS object_count, ' ||
      CASE
        WHEN ho.has_metadata THEN 'COALESCE(SUM(CASE WHEN (metadata->>''size'') ~ ''^[0-9]+$'' THEN (metadata->>''size'')::bigint ELSE 0 END), 0)::bigint'
        ELSE 'NULL::bigint'
      END || ' AS total_bytes FROM storage.objects GROUP BY bucket_id ORDER BY bucket_id',
      false, false, ''
    )
    ELSE NULL::xml
  END
  COLUMNS
    bucket_id TEXT PATH 'bucket_id',
    object_count BIGINT PATH 'object_count',
    total_bytes BIGINT PATH 'total_bytes'
) x
WHERE ho.ok AND ho.has_bucket_id
UNION ALL
SELECT
  CASE
    WHEN NOT ho.ok THEN 'MISSING_PREREQ_TABLE: storage.objects'
    ELSE 'MISSING_PREREQ_COLUMN: storage.objects.bucket_id'
  END AS check_status,
  NULL::text, NULL::bigint, NULL::bigint
FROM has_obj ho
WHERE NOT (ho.ok AND ho.has_bucket_id);

-- 4C. Existing Storage RLS Status & Policies (storage schema)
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

SELECT
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'storage'
ORDER BY tablename, policyname;
