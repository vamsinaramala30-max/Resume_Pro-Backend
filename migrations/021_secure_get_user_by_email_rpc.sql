-- ============================================================================
-- Migration 021: Secure public.get_user_by_email(TEXT) RPC
-- ============================================================================
-- Purpose:
--   Eliminates unauthorized exposure of password hashes and OTP hashes via
--   public.get_user_by_email(TEXT), hardens search_path, removes unnecessary
--   SECURITY DEFINER privileges, and revokes EXECUTE from PUBLIC, anon,
--   authenticated, and service_role (dependency audit confirmed 0 callers).
--
-- Parser Compatibility Note:
--   Uses top-level CREATE OR REPLACE FUNCTION with standard $$ delimiters
--   (avoiding nested dollar-quoting inside DO $$ blocks, which some SQL
--   splitters/editors reject). Requires public.users from Migration 001.
--
-- Rollback & Recovery Notes:
--   - Granting EXECUTE to service_role alone is ONLY a partial access restoration:
--     it does NOT restore SECURITY DEFINER or unredacted password/OTP hashes.
--   - Restoring the legacy 001 definition (which exposed password & OTP hashes) is
--     strongly discouraged for security reasons. Any backend caller needing user
--     records should query public.users via supabaseAdmin instead of this RPC.
--
-- Owner Privilege Note:
--   - In PostgreSQL, the function owner (e.g., postgres / supabase_admin) retains
--     implicit EXECUTE privilege even after REVOKE ALL FROM PUBLIC, anon,
--     authenticated, service_role. Because the function is now SECURITY INVOKER
--     with SET search_path = public, pg_temp and NULL-redacted hash columns,
--     even owner execution cannot leak credential or OTP hashes.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.get_user_by_email(user_email TEXT)
RETURNS TABLE (
  id UUID,
  email TEXT,
  name TEXT,
  password TEXT,
  role TEXT,
  plan TEXT,
  subscription_status TEXT,
  email_otp_hash TEXT,
  email_otp_expires_at TIMESTAMPTZ,
  email_otp_attempts INTEGER,
  email_otp_last_sent_at TIMESTAMPTZ,
  password_reset_otp_hash TEXT,
  password_reset_otp_expires_at TIMESTAMPTZ,
  password_reset_otp_attempts INTEGER,
  password_reset_otp_last_sent_at TIMESTAMPTZ,
  email_verified BOOLEAN
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT
    u.id,
    u.email,
    u.name,
    NULL::TEXT AS password,
    u.role,
    u.plan,
    u.subscription_status,
    NULL::TEXT AS email_otp_hash,
    u.email_otp_expires_at,
    u.email_otp_attempts,
    u.email_otp_last_sent_at,
    NULL::TEXT AS password_reset_otp_hash,
    u.password_reset_otp_expires_at,
    u.password_reset_otp_attempts,
    u.password_reset_otp_last_sent_at,
    u.email_verified
  FROM public.users u
  WHERE lower(u.email) = lower(trim(user_email));
END;
$$;

REVOKE ALL ON FUNCTION public.get_user_by_email(TEXT) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
