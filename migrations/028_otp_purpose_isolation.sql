-- ============================================================================
-- Migration 028: OTP Purpose Isolation (emailVerification vs emailLogin)
-- ============================================================================
-- Safe & Idempotent:
--   - Adds purpose column to public.email_verification_tokens with default
--     'emailVerification' so all existing records are preserved as verification.
--   - Enforces CHECK constraint allowing only 'emailVerification' and 'emailLogin'.
--   - Adds composite index for (user_id, purpose, used, created_at DESC).
--   - Updates public.increment_otp_attempt_atomic preserving exact signature,
--     return contract, passwordReset behavior, SECURITY DEFINER, search_path,
--     and service_role-only execution grants.
-- ============================================================================

BEGIN;

-- 1) Add purpose column with backward-compatible default for existing rows
ALTER TABLE public.email_verification_tokens
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'emailVerification';

-- Ensure column defaults/nullability remain enforced if column pre-existed
UPDATE public.email_verification_tokens
SET purpose = 'emailVerification'
WHERE purpose IS NULL;

ALTER TABLE public.email_verification_tokens
  ALTER COLUMN purpose SET DEFAULT 'emailVerification',
  ALTER COLUMN purpose SET NOT NULL;

-- 2) Restrict allowed purposes to emailVerification and emailLogin
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.email_verification_tokens'::regclass
      AND conname = 'email_verification_tokens_purpose_check'
  ) THEN
    ALTER TABLE public.email_verification_tokens
      ADD CONSTRAINT email_verification_tokens_purpose_check
      CHECK (purpose IN ('emailVerification', 'emailLogin'));
  END IF;
END $$;

-- 3) Composite index for purpose-isolated lookups, invalidation, and resend rules
CREATE INDEX IF NOT EXISTS idx_evt_user_purpose_used_created
  ON public.email_verification_tokens(user_id, purpose, used, created_at DESC);

-- 4) Update atomic OTP failed-attempt increment RPC with purpose isolation
--    Signature, return type, SECURITY DEFINER, search_path, and passwordReset
--    behavior are preserved identically to migration 013.
CREATE OR REPLACE FUNCTION public.increment_otp_attempt_atomic(
  p_token_type TEXT,
  p_token_id UUID,
  p_max_attempts INTEGER DEFAULT 5
)
RETURNS TABLE (
  updated BOOLEAN,
  attempts INTEGER,
  locked BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempts INTEGER;
BEGIN
  IF p_token_type IN ('emailVerification', 'emailLogin') THEN
    UPDATE public.email_verification_tokens evt
    SET attempts = evt.attempts + 1
    WHERE evt.id = p_token_id
      AND evt.purpose = p_token_type
      AND evt.used = false
      AND evt.expires_at > NOW()
      AND evt.attempts < p_max_attempts
    RETURNING evt.attempts INTO v_attempts;
  ELSIF p_token_type = 'passwordReset' THEN
    UPDATE public.password_reset_tokens prt
    SET attempts = prt.attempts + 1
    WHERE prt.id = p_token_id
      AND prt.used = false
      AND prt.expires_at > NOW()
      AND prt.attempts < p_max_attempts
    RETURNING prt.attempts INTO v_attempts;
  ELSE
    RAISE EXCEPTION 'Invalid token type: %', p_token_type;
  END IF;

  IF NOT FOUND THEN
    updated := false;
    attempts := p_max_attempts;
    locked := true;
    RETURN NEXT;
    RETURN;
  END IF;

  updated := true;
  attempts := v_attempts;
  locked := (v_attempts >= p_max_attempts);
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_otp_attempt_atomic(TEXT, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_otp_attempt_atomic(TEXT, UUID, INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
