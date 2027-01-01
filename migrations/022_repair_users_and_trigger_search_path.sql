-- Migration 022: Repair users.last_login, harden trigger search_path, grant bootstrap RPC, drop redundant index
-- Safe & idempotent: preserves all existing data.

BEGIN;

-- 1. Repair missing last_login column on public.users (omitted in 001 -> 004 upgrade path)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ;

-- 2. Harden existing trigger functions with explicit search_path
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_audit_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Audit history records are immutable and cannot be modified or deleted.';
END;
$$;

-- 3. Grant EXECUTE on bootstrap_initial_super_admin to service_role (if function exists)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'bootstrap_initial_super_admin'
  ) THEN
    REVOKE ALL ON FUNCTION public.bootstrap_initial_super_admin(TEXT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.bootstrap_initial_super_admin(TEXT) TO service_role;
  END IF;
END $$;

-- 4. Drop redundant index from unnumbered career_profile.sql if present (user_id is already UNIQUE)
DROP INDEX IF EXISTS public.idx_career_profiles_user_id;

COMMIT;
