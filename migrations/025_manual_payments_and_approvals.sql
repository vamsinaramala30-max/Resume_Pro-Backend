-- Migration 025: Manual & Razorpay-verified payment requests, owner approvals, and atomic RPCs
-- Enforces: every premium membership activation requires explicit owner/super_admin approval.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Payment requests (created by manual submission OR after server-side Razorpay signature verification)
CREATE TABLE IF NOT EXISTS public.payment_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES public.subscription_plans(id),
  payment_record_id UUID REFERENCES public.payments(id) ON DELETE SET NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  payment_method TEXT NOT NULL CHECK (payment_method IN ('razorpay', 'upi', 'bank_transfer', 'qr', 'other')),
  transaction_reference TEXT NOT NULL,
  proof_storage_path TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  user_note TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_requests_user_status
  ON public.payment_requests (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_requests_status_created
  ON public.payment_requests (status, created_at ASC);

-- Prevent duplicate claims of the same transaction reference across pending/approved requests
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_requests_ref_active_unique
  ON public.payment_requests (lower(payment_method), lower(trim(transaction_reference)))
  WHERE status IN ('pending', 'approved');

DROP TRIGGER IF EXISTS update_payment_requests_updated_at ON public.payment_requests;
CREATE TRIGGER update_payment_requests_updated_at
  BEFORE UPDATE ON public.payment_requests
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 2. Immutable payment approval decision history
CREATE TABLE IF NOT EXISTS public.payment_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_request_id UUID NOT NULL UNIQUE REFERENCES public.payment_requests(id) ON DELETE RESTRICT,
  reviewer_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decision_note TEXT DEFAULT '',
  subscription_id UUID REFERENCES public.user_subscriptions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_payment_approvals_immutable ON public.payment_approvals;
CREATE TRIGGER trg_payment_approvals_immutable
  BEFORE UPDATE OR DELETE ON public.payment_approvals
  FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_history_mutation();

-- 3. RLS & Grants
ALTER TABLE public.payment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_approvals ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.payment_requests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.payment_approvals FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Service role manages payment requests" ON public.payment_requests;
CREATE POLICY "Service role manages payment requests"
  ON public.payment_requests FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role manages payment approvals" ON public.payment_approvals;
CREATE POLICY "Service role manages payment approvals"
  ON public.payment_approvals FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 4. Atomic SECURITY DEFINER RPC: Approve payment request -> activate subscription -> log audit
CREATE OR REPLACE FUNCTION public.approve_payment_request(
  p_request_id UUID,
  p_reviewer_id UUID,
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.payment_requests%ROWTYPE;
  v_plan public.subscription_plans%ROWTYPE;
  v_reviewer RECORD;
  v_sub_id UUID;
  v_starts_at TIMESTAMPTZ := NOW();
  v_expires_at TIMESTAMPTZ;
BEGIN
  IF p_reviewer_id IS NULL THEN
    RAISE EXCEPTION 'REVIEWER_REQUIRED';
  END IF;

  -- Enforce trusted backend/service_role execution context
  IF current_user NOT IN ('service_role', 'postgres', 'ci_test') THEN
    RAISE EXCEPTION 'UNAUTHORIZED_EXECUTION_CONTEXT';
  END IF;

  -- Verify reviewer is an active, verified super_admin in DB
  SELECT u.role, u.account_status, u.email_verified, ap.is_active AS admin_active, ar.slug AS admin_role
  INTO v_reviewer
  FROM public.users u
  JOIN public.admin_profiles ap ON ap.user_id = u.id
  JOIN public.admin_roles ar ON ar.id = ap.admin_role_id
  WHERE u.id = p_reviewer_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REVIEWER_NOT_ADMIN';
  END IF;

  IF v_reviewer.role <> 'admin' OR v_reviewer.account_status <> 'active' OR COALESCE(v_reviewer.email_verified, false) = false THEN
    RAISE EXCEPTION 'REVIEWER_ACCOUNT_NOT_AUTHORIZED';
  END IF;

  IF v_reviewer.admin_active IS NOT TRUE OR v_reviewer.admin_role <> 'super_admin' THEN
    RAISE EXCEPTION 'SUPER_ADMIN_REQUIRED';
  END IF;

  SELECT * INTO v_req
  FROM public.payment_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_REQUEST_NOT_FOUND';
  END IF;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'PAYMENT_REQUEST_ALREADY_PROCESSED';
  END IF;

  IF v_req.user_id = p_reviewer_id THEN
    RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN';
  END IF;

  SELECT * INTO v_plan
  FROM public.subscription_plans
  WHERE id = v_req.plan_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SUBSCRIPTION_PLAN_NOT_FOUND';
  END IF;

  v_expires_at := CASE
    WHEN v_plan.duration_days IS NOT NULL THEN v_starts_at + (v_plan.duration_days || ' days')::INTERVAL
    ELSE NULL
  END;

  UPDATE public.payment_requests
  SET status = 'approved', updated_at = NOW()
  WHERE id = v_req.id;

  INSERT INTO public.user_subscriptions (
    user_id, plan_id, source, status, starts_at, expires_at, granted_by, admin_note
  )
  VALUES (
    v_req.user_id,
    v_req.plan_id,
    CASE WHEN v_req.payment_method = 'razorpay' THEN 'razorpay' ELSE 'manual_payment' END,
    'active',
    v_starts_at,
    v_expires_at,
    p_reviewer_id,
    COALESCE(p_note, '')
  )
  RETURNING id INTO v_sub_id;

  INSERT INTO public.payment_approvals (
    payment_request_id, reviewer_id, decision, decision_note, subscription_id
  )
  VALUES (
    v_req.id, p_reviewer_id, 'approved', COALESCE(p_note, ''), v_sub_id
  );

  UPDATE public.users
  SET
    plan = v_plan.db_plan,
    entitlement_tier = CASE WHEN v_plan.db_plan = 'FREE' THEN 'FREE' ELSE 'PRO' END,
    subscription_status = 'active',
    subscription_start_date = v_starts_at,
    subscription_end_date = v_expires_at,
    cancel_at_period_end = false,
    subscription_cancelled_at = NULL,
    updated_at = NOW()
  WHERE id = v_req.user_id;

  INSERT INTO public.security_audit_logs (user_id, actor_id, event_type, status, metadata)
  VALUES (
    v_req.user_id,
    p_reviewer_id,
    'PAYMENT_REQUEST_APPROVED',
    'success',
    jsonb_build_object(
      'payment_request_id', v_req.id,
      'subscription_id', v_sub_id,
      'plan_id', v_req.plan_id,
      'expires_at', v_expires_at
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'payment_request_id', v_req.id,
    'subscription_id', v_sub_id,
    'expires_at', v_expires_at
  );
END;
$$;

-- 5. Atomic SECURITY DEFINER RPC: Reject payment request
CREATE OR REPLACE FUNCTION public.reject_payment_request(
  p_request_id UUID,
  p_reviewer_id UUID,
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_req public.payment_requests%ROWTYPE;
  v_reviewer RECORD;
BEGIN
  IF p_reviewer_id IS NULL THEN
    RAISE EXCEPTION 'REVIEWER_REQUIRED';
  END IF;

  IF current_user NOT IN ('service_role', 'postgres', 'ci_test') THEN
    RAISE EXCEPTION 'UNAUTHORIZED_EXECUTION_CONTEXT';
  END IF;

  SELECT u.role, u.account_status, u.email_verified, ap.is_active AS admin_active, ar.slug AS admin_role
  INTO v_reviewer
  FROM public.users u
  JOIN public.admin_profiles ap ON ap.user_id = u.id
  JOIN public.admin_roles ar ON ar.id = ap.admin_role_id
  WHERE u.id = p_reviewer_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'REVIEWER_NOT_ADMIN';
  END IF;

  IF v_reviewer.role <> 'admin' OR v_reviewer.account_status <> 'active' OR COALESCE(v_reviewer.email_verified, false) = false THEN
    RAISE EXCEPTION 'REVIEWER_ACCOUNT_NOT_AUTHORIZED';
  END IF;

  IF v_reviewer.admin_active IS NOT TRUE OR v_reviewer.admin_role <> 'super_admin' THEN
    RAISE EXCEPTION 'SUPER_ADMIN_REQUIRED';
  END IF;

  SELECT * INTO v_req
  FROM public.payment_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_REQUEST_NOT_FOUND';
  END IF;

  IF v_req.user_id = p_reviewer_id THEN
    RAISE EXCEPTION 'SELF_REJECTION_FORBIDDEN';
  END IF;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'PAYMENT_REQUEST_ALREADY_PROCESSED';
  END IF;

  UPDATE public.payment_requests
  SET status = 'rejected', updated_at = NOW()
  WHERE id = v_req.id;

  INSERT INTO public.payment_approvals (
    payment_request_id, reviewer_id, decision, decision_note, subscription_id
  )
  VALUES (
    v_req.id, p_reviewer_id, 'rejected', COALESCE(p_note, ''), NULL
  );

  INSERT INTO public.security_audit_logs (user_id, actor_id, event_type, status, metadata)
  VALUES (
    v_req.user_id,
    p_reviewer_id,
    'PAYMENT_REQUEST_REJECTED',
    'success',
    jsonb_build_object('payment_request_id', v_req.id, 'note', COALESCE(p_note, ''))
  );

  RETURN jsonb_build_object('ok', true, 'payment_request_id', v_req.id, 'decision', 'rejected');
END;
$$;

REVOKE ALL ON FUNCTION public.approve_payment_request(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_payment_request(UUID, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.reject_payment_request(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_payment_request(UUID, UUID, TEXT) TO service_role;

COMMIT;
