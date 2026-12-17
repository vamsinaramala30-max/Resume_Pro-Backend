-- ============================================================================
-- Migration 016: Subscription pricing, periods, cancellation, and payment safety
-- ============================================================================
-- Additive and non-destructive. Apply manually after migration 013.

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS subscription_cancelled_at TIMESTAMPTZ;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS subscription_start_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS subscription_end_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_amount INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payments_status_check;

ALTER TABLE public.payments
  ADD CONSTRAINT payments_status_check
  CHECK (status IN ('created', 'paid', 'failed', 'verified', 'partially_refunded', 'refunded'));

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_order_id_unique
  ON public.payments(order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_user_period
  ON public.payments(user_id, status, subscription_start_date, subscription_end_date);

CREATE TABLE IF NOT EXISTS public.payment_refunds (
  refund_id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_refunds_payment_id
  ON public.payment_refunds(payment_id);

ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role manages payment refunds" ON public.payment_refunds;
CREATE POLICY "Service role manages payment refunds"
  ON public.payment_refunds
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

ALTER TABLE public.payment_webhook_events
  ADD COLUMN IF NOT EXISTS event_status TEXT NOT NULL DEFAULT 'processed';

-- The order row, amount, currency, plan, payment id, and entitlement update are
-- checked and committed atomically. Only the backend service role may execute it.
CREATE OR REPLACE FUNCTION public.activate_verified_order(
  p_order_id TEXT,
  p_payment_id TEXT,
  p_user_id UUID,
  p_plan_id TEXT,
  p_amount INTEGER,
  p_currency TEXT
)
RETURNS TABLE (
  activated BOOLEAN,
  subscription_start_date TIMESTAMPTZ,
  subscription_end_date TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_user public.users%ROWTYPE;
  v_now TIMESTAMPTZ := NOW();
  v_base TIMESTAMPTZ;
  v_duration INTEGER;
  v_expected_amount INTEGER;
  v_subscription_start TIMESTAMPTZ;
  v_subscription_end TIMESTAMPTZ;
BEGIN
  IF p_plan_id = 'PRO_MONTHLY' THEN
    v_duration := 30;
    v_expected_amount := 4900;
  ELSIF p_plan_id = 'PRO_YEARLY' THEN
    v_duration := 365;
    v_expected_amount := 49900;
  ELSE
    RAISE EXCEPTION 'Unsupported billing plan' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payment
  FROM public.payments
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pending payment order not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_payment.user_id <> p_user_id
     OR v_payment.plan_id <> p_plan_id
     OR v_payment.amount <> v_expected_amount
     OR p_amount <> v_expected_amount
     OR upper(v_payment.currency) <> 'INR'
     OR upper(p_currency) <> 'INR' THEN
    RAISE EXCEPTION 'Pending order ownership or billing details mismatch' USING ERRCODE = '22023';
  END IF;

  IF v_payment.status = 'verified' THEN
    IF v_payment.payment_id <> p_payment_id THEN
      RAISE EXCEPTION 'Order was settled with another payment' USING ERRCODE = '23505';
    END IF;
    activated := false;
    subscription_start_date := v_payment.subscription_start_date;
    subscription_end_date := v_payment.subscription_end_date;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payment.status <> 'created' THEN
    RAISE EXCEPTION 'Payment order is not awaiting settlement' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payments
    WHERE payment_id = p_payment_id AND order_id <> p_order_id
  ) THEN
    RAISE EXCEPTION 'Payment is already associated with another order' USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_user
  FROM public.users
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment owner does not exist' USING ERRCODE = 'P0002';
  END IF;

  IF v_user.is_founder_lifetime OR v_user.entitlement_tier = 'FOUNDER' THEN
    RAISE EXCEPTION 'Founder account cannot be charged for Premium access' USING ERRCODE = '22023';
  END IF;

  v_base := v_now;
  IF lower(coalesce(v_user.subscription_status, 'inactive')) IN ('active', 'canceled')
     AND v_user.subscription_end_date > v_now THEN
    v_base := v_user.subscription_end_date;
  END IF;

  v_subscription_start := v_base;
  v_subscription_end := v_base + make_interval(days => v_duration);
  subscription_start_date := v_subscription_start;
  subscription_end_date := v_subscription_end;
  activated := true;

  UPDATE public.payments
  SET payment_id = p_payment_id,
      status = 'verified',
      subscription_start_date = v_subscription_start,
      subscription_end_date = v_subscription_end,
      updated_at = v_now
  WHERE id = v_payment.id;

  UPDATE public.users
  SET plan = 'PRO',
      entitlement_tier = p_plan_id,
      subscription_status = 'active',
      subscription_start_date = CASE
        WHEN lower(coalesce(v_user.subscription_status, 'inactive')) IN ('active', 'canceled')
             AND v_user.subscription_end_date > v_now
          THEN coalesce(v_user.subscription_start_date, v_now)
        ELSE v_now
      END,
      subscription_end_date = v_subscription_end,
      cancel_at_period_end = false,
      subscription_cancelled_at = NULL,
      updated_at = v_now
  WHERE id = p_user_id;

  RETURN NEXT;
END;
$$;

-- Refund records and entitlement restoration are idempotent per Razorpay refund id.
CREATE OR REPLACE FUNCTION public.record_payment_refund(
  p_payment_id TEXT,
  p_refund_id TEXT,
  p_refund_amount INTEGER
)
RETURNS TABLE (
  refunded BOOLEAN,
  payment_status TEXT,
  refund_amount INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_user_id UUID;
  v_plan_id TEXT;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_refund_total INTEGER;
  v_refund_amount INTEGER;
  v_payment_status TEXT;
  v_was_fully_refunded BOOLEAN;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF p_refund_id IS NULL OR length(trim(p_refund_id)) = 0 OR p_refund_amount <= 0 THEN
    RAISE EXCEPTION 'Refund identity and positive amount are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_payment
  FROM public.payments
  WHERE payment_id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Refund payment not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_payment.status NOT IN ('verified', 'partially_refunded', 'refunded') THEN
    RAISE EXCEPTION 'Only settled payments can be refunded' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.payment_refunds (refund_id, payment_id, amount)
  VALUES (p_refund_id, p_payment_id, p_refund_amount)
  ON CONFLICT (refund_id) DO NOTHING;

  IF EXISTS (
    SELECT 1 FROM public.payment_refunds
    WHERE refund_id = p_refund_id
      AND (payment_id <> p_payment_id OR amount <> p_refund_amount)
  ) THEN
    RAISE EXCEPTION 'Refund identity conflicts with an existing record' USING ERRCODE = '23505';
  END IF;

  SELECT COALESCE(SUM(amount), 0)::INTEGER INTO v_refund_total
  FROM public.payment_refunds
  WHERE payment_id = p_payment_id;

  v_payment_status := CASE WHEN v_refund_total >= v_payment.amount THEN 'refunded' ELSE 'partially_refunded' END;
  v_refund_amount := LEAST(v_refund_total, v_payment.amount);
  v_was_fully_refunded := v_payment_status = 'refunded';
  payment_status := v_payment_status;
  refund_amount := v_refund_amount;
  refunded := v_was_fully_refunded;

  UPDATE public.payments
  SET status = v_payment_status,
      refund_amount = v_refund_amount,
      refund_id = COALESCE(refund_id, p_refund_id),
      refunded_at = CASE WHEN v_was_fully_refunded THEN COALESCE(refunded_at, v_now) ELSE refunded_at END,
      updated_at = v_now
  WHERE id = v_payment.id;

  IF v_was_fully_refunded THEN
    v_user_id := v_payment.user_id;
    SELECT p.plan_id, p.subscription_start_date, p.subscription_end_date
    INTO v_plan_id, v_start, v_end
    FROM public.payments p
    WHERE p.user_id = v_user_id
      AND p.status = 'verified'
      AND p.subscription_end_date > v_now
    ORDER BY p.subscription_start_date ASC
    LIMIT 1;

    IF v_plan_id IS NULL THEN
      UPDATE public.users
      SET plan = 'FREE',
          entitlement_tier = 'FREE',
          subscription_status = 'inactive',
          subscription_start_date = NULL,
          subscription_end_date = v_now,
          cancel_at_period_end = false,
          subscription_cancelled_at = NULL,
          updated_at = v_now
      WHERE id = v_user_id
        AND is_founder_lifetime = false;
    ELSE
      UPDATE public.users
      SET plan = 'PRO',
          entitlement_tier = v_plan_id,
          subscription_status = CASE WHEN cancel_at_period_end THEN 'canceled' ELSE 'active' END,
          subscription_start_date = v_start,
          subscription_end_date = v_end,
          updated_at = v_now
      WHERE id = v_user_id
        AND is_founder_lifetime = false;
    END IF;
  END IF;

  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_verified_order(TEXT, TEXT, UUID, TEXT, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_verified_order(TEXT, TEXT, UUID, TEXT, INTEGER, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.record_payment_refund(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_refund(TEXT, TEXT, INTEGER) TO service_role;
