-- ============================================================================
-- Migration 013: Phase 2 Security, Founder/Admin Separation & Payment Hardening
-- ============================================================================
-- Safe & idempotent: preserves all existing users, resumes, payments,
-- subscriptions, and history. Do NOT execute automatically against production
-- without owner review and backup.
--
-- Verification queries (run after applying):
--   SELECT role, entitlement_tier, is_founder_lifetime, count(*)
--     FROM public.users GROUP BY 1, 2, 3;
--   SELECT tablename, rowsecurity FROM pg_tables
--     WHERE schemaname = 'public'
--       AND tablename IN ('users','resumes','payments','subscribers','payment_webhook_events','security_audit_logs');
--   SELECT to_regprocedure('public.increment_otp_attempt_atomic(text,uuid,integer)');
--
-- Rollback instructions (non-destructive where possible):
--   DROP FUNCTION IF EXISTS public.increment_otp_attempt_atomic(TEXT, UUID, INTEGER);
--   DROP TABLE IF EXISTS public.security_audit_logs;
--   DROP TABLE IF EXISTS public.payment_webhook_events;
--   ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
--   ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_entitlement_tier_check;
--   -- Optionally drop added columns if rolling back code before 013:
--   -- ALTER TABLE public.users DROP COLUMN IF EXISTS entitlement_tier,
--   --   DROP COLUMN IF EXISTS is_founder_lifetime, DROP COLUMN IF EXISTS founder_granted_at,
--   --   DROP COLUMN IF EXISTS founder_granted_by, DROP COLUMN IF EXISTS founder_revoked_at,
--   --   DROP COLUMN IF EXISTS token_version, DROP COLUMN IF EXISTS failed_login_attempts,
--   --   DROP COLUMN IF EXISTS locked_until, DROP COLUMN IF EXISTS password_changed_at;
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Additive security & entitlement columns on public.users
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS entitlement_tier TEXT NOT NULL DEFAULT 'FREE',
  ADD COLUMN IF NOT EXISTS is_founder_lifetime BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS founder_granted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS founder_granted_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS founder_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

-- 2) Migrate any legacy role='owner' accounts to non-admin Founder lifetime entitlement
UPDATE public.users
SET role = 'user',
    is_founder_lifetime = true,
    entitlement_tier = 'FOUNDER',
    founder_granted_at = COALESCE(founder_granted_at, created_at, NOW()),
    plan = 'PRO',
    subscription_status = 'active'
WHERE lower(coalesce(role, 'user')) = 'owner';

-- Normalize any unexpected role strings safely to 'user' before adding CHECK constraint
UPDATE public.users
SET role = 'user'
WHERE lower(coalesce(role, 'user')) NOT IN ('user', 'admin');

-- Backfill entitlement_tier for existing paid PRO/TEAM users
UPDATE public.users
SET entitlement_tier = 'PRO'
WHERE entitlement_tier = 'FREE'
  AND is_founder_lifetime = false
  AND upper(coalesce(plan, 'FREE')) IN ('PRO', 'TEAM')
  AND lower(coalesce(subscription_status, 'inactive')) IN ('active', 'canceled');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass AND conname = 'users_role_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass AND conname = 'users_entitlement_tier_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_entitlement_tier_check
      CHECK (entitlement_tier IN ('FREE', 'PRO', 'PRO_MONTHLY', 'PRO_YEARLY', 'FOUNDER'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_users_founder_lifetime
  ON public.users(is_founder_lifetime)
  WHERE is_founder_lifetime = true;

CREATE INDEX IF NOT EXISTS idx_users_entitlement_tier
  ON public.users(entitlement_tier);

CREATE INDEX IF NOT EXISTS idx_users_locked_until
  ON public.users(locked_until)
  WHERE locked_until IS NOT NULL;

-- 3) Payment table hardening (refund tracking + plan_id + idempotency)
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS plan_id TEXT,
  ADD COLUMN IF NOT EXISTS refund_id TEXT,
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS webhook_event_id TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass AND conname = 'payments_status_check'
  ) THEN
    ALTER TABLE public.payments DROP CONSTRAINT payments_status_check;
  END IF;
  ALTER TABLE public.payments
    ADD CONSTRAINT payments_status_check
    CHECK (status IN ('created', 'paid', 'failed', 'verified', 'refunded'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_payment_id_unique
  ON public.payments(payment_id)
  WHERE payment_id IS NOT NULL;

-- 4) Webhook event deduplication table (service_role only)
CREATE TABLE IF NOT EXISTS public.payment_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  payment_id TEXT,
  order_id TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.payment_webhook_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages webhook events" ON public.payment_webhook_events;
CREATE POLICY "Service role manages webhook events"
  ON public.payment_webhook_events
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

-- 5) Security Audit Logs table (service_role only; never stores passwords/tokens/secrets)
CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'success',
  ip_address TEXT,
  user_agent TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sal_user_created
  ON public.security_audit_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sal_event_created
  ON public.security_audit_logs(event_type, created_at DESC);

ALTER TABLE public.security_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages security audit logs" ON public.security_audit_logs;
CREATE POLICY "Service role manages security audit logs"
  ON public.security_audit_logs
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

-- 6) Atomic OTP failed-attempt increment RPC (eliminates parallel brute-force race)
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
  IF p_token_type = 'emailVerification' THEN
    UPDATE public.email_verification_tokens evt
    SET attempts = evt.attempts + 1
    WHERE evt.id = p_token_id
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

-- 7) Harden existing RLS policies safely
DROP POLICY IF EXISTS "Admins can read all users" ON public.users;
DROP POLICY IF EXISTS "Service role manages users" ON public.users;
CREATE POLICY "Service role manages users"
  ON public.users
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Users can update own resumes" ON public.resumes;
CREATE POLICY "Users can update own resumes"
  ON public.resumes
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role manages payments" ON public.payments;
CREATE POLICY "Service role manages payments"
  ON public.payments
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

DROP POLICY IF EXISTS "Service role manages subscribers" ON public.subscribers;
CREATE POLICY "Service role manages subscribers"
  ON public.subscribers
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
