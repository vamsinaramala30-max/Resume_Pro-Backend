-- ============================================================================
-- Migration 019: Granular Admin RBAC, MFA Metadata, Append-Only Change History & Security Events
-- ============================================================================
-- Prerequisite: Migrations 001..018 (safe & idempotent; preserves all existing data).
-- Safe Recovery / Forward-Fix Policy:
--   - Do NOT run destructive DROP TABLE commands in production.
--   - To disable a role or admin profile safely: UPDATE public.admin_profiles SET is_active = false.
--   - To fix schema issues: apply an additive forward-fix migration (021+).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Admin Roles (4-tier least-privilege hierarchy)
CREATE TABLE IF NOT EXISTS public.admin_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL CHECK (slug IN ('super_admin', 'database_admin', 'content_admin', 'auditor')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  hierarchy_level INTEGER NOT NULL CHECK (hierarchy_level BETWEEN 1 AND 100),
  is_system BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2) Admin Permissions
CREATE TABLE IF NOT EXISTS public.admin_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3) Admin Role-to-Permission Mappings
CREATE TABLE IF NOT EXISTS public.admin_role_permissions (
  role_id UUID NOT NULL REFERENCES public.admin_roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES public.admin_permissions(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, permission_id)
);
CREATE INDEX IF NOT EXISTS idx_admin_role_permissions_perm_id
  ON public.admin_role_permissions(permission_id);

-- 4) Admin Profiles (1:1 extension of public.users; preserves existing custom JWT auth)
-- TOTP secrets MUST be encrypted with AES-256-GCM using a key managed outside PostgreSQL.
-- Backup codes MUST be stored only as cryptographic hashes (scrypt/SHA-256), never plaintext.
CREATE TABLE IF NOT EXISTS public.admin_profiles (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  admin_role_id UUID NOT NULL REFERENCES public.admin_roles(id) ON DELETE RESTRICT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  mfa_enabled BOOLEAN NOT NULL DEFAULT false,
  mfa_secret_encrypted TEXT,
  mfa_verified_at TIMESTAMPTZ,
  mfa_backup_codes_hash JSONB NOT NULL DEFAULT '[]'::jsonb,
  admin_token_version INTEGER NOT NULL DEFAULT 0 CHECK (admin_token_version >= 0),
  last_admin_login_at TIMESTAMPTZ,
  assigned_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_profiles_role_active
  ON public.admin_profiles(admin_role_id, is_active);

-- 5) Append-Only Data Change History (for DB Builder diffing & version restore)
CREATE TABLE IF NOT EXISTS public.data_change_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'ACTIVATE', 'DEACTIVATE', 'RESTORE')),
  before_data JSONB,
  after_data JSONB,
  changed_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  change_reason TEXT NOT NULL DEFAULT '',
  restored_from_id UUID REFERENCES public.data_change_history(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_data_change_history_record
  ON public.data_change_history(table_name, record_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_change_history_actor
  ON public.data_change_history(changed_by, created_at DESC);

-- 6) Security Events (high-severity anomaly & security monitoring)
CREATE TABLE IF NOT EXISTS public.security_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  resolved_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_security_events_status_sev
  ON public.security_events(status, severity, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_user_created
  ON public.security_events(user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

-- 7) Enforce Append-Only Immutability on Audit & Change History Tables
CREATE OR REPLACE FUNCTION public.prevent_audit_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Audit and change history records in % are append-only and cannot be modified or deleted.', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_data_change_history_immutable ON public.data_change_history;
CREATE TRIGGER trg_data_change_history_immutable
  BEFORE UPDATE OR DELETE ON public.data_change_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_history_mutation();

DO $$
BEGIN
  IF to_regclass('public.security_audit_logs') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_security_audit_logs_immutable ON public.security_audit_logs;
    CREATE TRIGGER trg_security_audit_logs_immutable
      BEFORE UPDATE OR DELETE ON public.security_audit_logs
      FOR EACH ROW
      EXECUTE FUNCTION public.prevent_audit_history_mutation();
  END IF;
END $$;

-- 8) Updated-at Triggers
DO $$
DECLARE
  tbl TEXT;
  trig_name TEXT;
BEGIN
  IF to_regprocedure('public.update_updated_at_column()') IS NOT NULL THEN
    FOREACH tbl IN ARRAY ARRAY['admin_roles', 'admin_profiles'] LOOP
      trig_name := 'update_' || tbl || '_updated_at';
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = tbl AND t.tgname = trig_name
      ) THEN
        EXECUTE format(
          'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column()',
          trig_name, tbl
        );
      END IF;
    END LOOP;
  END IF;
END $$;

-- 9) Strict RLS & Least-Privilege Grants
DO $$
DECLARE
  tbl TEXT;
  pol TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'admin_roles',
    'admin_permissions',
    'admin_role_permissions',
    'admin_profiles',
    'data_change_history',
    'security_events'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', tbl);
    pol := 'Service role manages ' || replace(tbl, '_', ' ');
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL USING (auth.jwt() ->> ''role'' = ''service_role'') WITH CHECK (auth.jwt() ->> ''role'' = ''service_role'')',
        pol, tbl
      );
    END IF;
  END LOOP;
END $$;

-- 10) Seed Canonical 4 Admin Roles & Granular Permissions (Idempotent)
INSERT INTO public.admin_roles (slug, name, description, hierarchy_level, is_system) VALUES
  ('super_admin', 'Super Admin', 'Full platform governance, admin role assignment, founder grants, and security resolution.', 100, true),
  ('database_admin', 'Database Admin', 'Taxonomy/assessment CRUD, version restore, bulk imports/exports, and AI queue approval.', 80, true),
  ('content_admin', 'Content Admin', 'Manage domains, roles, skills, topics, mappings, questions, and AI content review.', 60, true),
  ('auditor', 'Auditor', 'Read-only access to dashboard stats, masked users, audit logs, change history, and security events.', 40, true)
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  hierarchy_level = EXCLUDED.hierarchy_level,
  updated_at = NOW();

INSERT INTO public.admin_permissions (code, category, description) VALUES
  ('dashboard.stats.read', 'overview', 'View admin dashboard overview statistics and database health'),
  ('users.read', 'users', 'View user directory with PII masking'),
  ('admin.roles.assign', 'governance', 'Create/update admin profiles and assign admin roles'),
  ('founder.entitlement.manage', 'governance', 'Grant or revoke Founder lifetime entitlement'),
  ('taxonomy.read', 'taxonomy', 'Read domains, roles, categories, skills, topics, and mappings'),
  ('taxonomy.write', 'taxonomy', 'Create, edit, activate, or deactivate domains, roles, categories, skills, and mappings'),
  ('questions.write', 'content', 'Create, edit, review, or retire assessment questions and configurations'),
  ('records.restore', 'database', 'Restore supported previous record versions from data_change_history'),
  ('data.import_export', 'database', 'Execute validated JSON/CSV bulk imports and exports'),
  ('ai.jobs.generate', 'ai', 'Submit natural-language AI data generation jobs'),
  ('ai.queue.approve', 'ai', 'Approve or reject AI-proposed records into production tables'),
  ('audit.logs.read', 'security', 'Read security audit logs, data change history, and security events'),
  ('security.events.manage', 'security', 'Acknowledge or resolve security events')
ON CONFLICT (code) DO UPDATE SET
  category = EXCLUDED.category,
  description = EXCLUDED.description;

-- Map permissions to roles cleanly
INSERT INTO public.admin_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.admin_roles r
JOIN public.admin_permissions p ON (
  (r.slug = 'super_admin') OR
  (r.slug = 'database_admin' AND p.code IN (
    'dashboard.stats.read', 'users.read', 'taxonomy.read', 'taxonomy.write',
    'questions.write', 'records.restore', 'data.import_export',
    'ai.jobs.generate', 'ai.queue.approve', 'audit.logs.read'
  )) OR
  (r.slug = 'content_admin' AND p.code IN (
    'dashboard.stats.read', 'taxonomy.read', 'taxonomy.write',
    'questions.write', 'ai.jobs.generate', 'ai.queue.approve'
  )) OR
  (r.slug = 'auditor' AND p.code IN (
    'dashboard.stats.read', 'users.read', 'taxonomy.read', 'audit.logs.read'
  ))
)
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- 11) Controlled Initial Super Admin Bootstrap Function
-- Does NOT auto-promote existing admins. Can only succeed when ZERO active super_admins exist.
CREATE OR REPLACE FUNCTION public.bootstrap_initial_super_admin(p_email TEXT)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_super_role_id UUID;
  v_existing_super_count INTEGER;
BEGIN
  SELECT id INTO v_super_role_id FROM public.admin_roles WHERE slug = 'super_admin';
  IF v_super_role_id IS NULL THEN
    RAISE EXCEPTION 'super_admin role is not seeded';
  END IF;

  SELECT count(*) INTO v_existing_super_count
  FROM public.admin_profiles ap
  WHERE ap.admin_role_id = v_super_role_id AND ap.is_active = true;

  IF v_existing_super_count > 0 THEN
    RAISE EXCEPTION 'An active super_admin already exists. Use super_admin role management instead.';
  END IF;

  SELECT id INTO v_user_id
  FROM public.users
  WHERE lower(email) = lower(trim(p_email))
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'No user found with email %', p_email;
  END IF;

  UPDATE public.users SET role = 'admin', updated_at = NOW() WHERE id = v_user_id;

  INSERT INTO public.admin_profiles (user_id, admin_role_id, is_active, assigned_by)
  VALUES (v_user_id, v_super_role_id, true, v_user_id)
  ON CONFLICT (user_id) DO UPDATE SET
    admin_role_id = v_super_role_id,
    is_active = true,
    updated_at = NOW();

  RETURN v_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.bootstrap_initial_super_admin(TEXT) FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
