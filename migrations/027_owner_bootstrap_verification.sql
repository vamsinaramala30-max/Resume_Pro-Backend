-- Migration 027: Owner Bootstrap Verification Script (MANUAL EXECUTION ONLY)
-- DO NOT run automatically in CI or before vamsinaramala30@gmail.com has registered & verified email.
--
-- Pre-conditions:
--   1. Migrations 001 through 026 have been applied.
--   2. User 'vamsinaramala30@gmail.com' has registered and verified their email (email_verified = true).
--   3. After running this script, the owner must immediately sign in to /admin and enroll TOTP MFA.

DO $$
DECLARE
  v_owner_email CONSTANT TEXT := 'vamsinaramala30@gmail.com';
  v_user_id UUID;
  v_verified BOOLEAN;
BEGIN
  SELECT id, email_verified INTO v_user_id, v_verified
  FROM public.users
  WHERE lower(email) = v_owner_email
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Owner user % has not registered yet. Register and verify email first.', v_owner_email;
  END IF;

  IF COALESCE(v_verified, false) = false THEN
    RAISE EXCEPTION 'Owner user % email is not verified yet.', v_owner_email;
  END IF;

  PERFORM public.bootstrap_initial_super_admin(v_owner_email);
END $$;
