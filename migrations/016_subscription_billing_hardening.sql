-- Atomic payment settlement and idempotent refund recording.

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS plan_id TEXT,
  ADD COLUMN IF NOT EXISTS refund_id TEXT,
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS webhook_event_id TEXT;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS subscription_cancelled_at TIMESTAMPTZ;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.payments'::regclass
      AND conname = 'payments_status_check'
  ) THEN
    ALTER TABLE public.payments DROP CONSTRAINT payments_status_check;
  END IF;

  ALTER TABLE public.payments
    ADD CONSTRAINT payments_status_check
    CHECK (status IN ('created', 'paid', 'failed', 'verified', 'refunded', 'partially_refunded'));
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_payment_id_unique
  ON public.payments(payment_id)
  WHERE payment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.payment_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id TEXT NOT NULL UNIQUE,
  payment_record_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_refunds_payment_id
  ON public.payment_refunds(payment_id, created_at);

ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role manages payment refunds" ON public.payment_refunds;
CREATE POLICY "Service role manages payment refunds"
  ON public.payment_refunds
  FOR ALL
  USING (auth.jwt() ->> 'role' = 'service_role')
  WITH CHECK (auth.jwt() ->> 'role' = 'service_role');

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
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_user public.users%ROWTYPE;
  v_expected_amount INTEGER;
  v_duration_days INTEGER;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
BEGIN
  IF p_plan_id = 'PRO_MONTHLY' THEN
    v_expected_amount := 4900;
    v_duration_days := 30;
  ELSIF p_plan_id = 'PRO_YEARLY' THEN
    v_expected_amount := 49900;
    v_duration_days := 365;
  ELSE
    RAISE EXCEPTION 'Unsupported subscription plan';
  END IF;

  IF p_amount IS DISTINCT FROM v_expected_amount
    OR UPPER(COALESCE(p_currency, '')) <> 'INR'
  THEN
    RAISE EXCEPTION 'Payment amount or currency does not match the plan';
  END IF;

  SELECT *
  INTO v_payment
  FROM public.payments
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment order not found';
  END IF;

  IF v_payment.user_id <> p_user_id
    OR v_payment.plan_id <> p_plan_id
    OR v_payment.amount <> v_expected_amount
    OR UPPER(COALESCE(v_payment.currency, '')) <> 'INR'
  THEN
    RAISE EXCEPTION 'Payment order details do not match';
  END IF;

  IF v_payment.status = 'verified' THEN
    IF v_payment.payment_id <> p_payment_id THEN
      RAISE EXCEPTION 'Payment order was settled with another payment';
    END IF;

    SELECT u.subscription_start_date, u.subscription_end_date
    INTO v_start, v_end
    FROM public.users AS u
    WHERE u.id = p_user_id;

    IF v_end IS NULL THEN
      RAISE EXCEPTION 'Settled payment has no subscription end date';
    END IF;

    activated := false;
    subscription_start_date := v_start;
    subscription_end_date := v_end;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_payment.status <> 'created' THEN
    RAISE EXCEPTION 'Payment order is not awaiting settlement';
  END IF;

  SELECT *
  INTO v_user
  FROM public.users
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment user not found';
  END IF;

  v_start := GREATEST(COALESCE(v_user.subscription_end_date, NOW()), NOW());
  v_end := v_start + make_interval(days => v_duration_days);

  UPDATE public.payments
  SET payment_id = p_payment_id,
      status = 'verified',
      updated_at = NOW()
  WHERE id = v_payment.id;

  UPDATE public.users
  SET plan = 'PRO',
      entitlement_tier = p_plan_id,
      subscription_status = 'active',
      subscription_start_date = v_start,
      subscription_end_date = v_end,
      cancel_at_period_end = false,
      subscription_cancelled_at = NULL,
      updated_at = NOW()
  WHERE id = p_user_id;

  activated := true;
  subscription_start_date := v_start;
  subscription_end_date := v_end;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_payment_refund(
  p_payment_id TEXT,
  p_refund_id TEXT,
  p_amount INTEGER
)
RETURNS TABLE (
  refunded BOOLEAN,
  status TEXT,
  refund_amount INTEGER,
  idempotent BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_existing public.payment_refunds%ROWTYPE;
  v_total_refunded INTEGER;
  v_status TEXT;
  v_inserted_id UUID;
BEGIN
  IF p_payment_id IS NULL OR p_refund_id IS NULL OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Refund details are invalid';
  END IF;

  SELECT *
  INTO v_payment
  FROM public.payments
  WHERE payment_id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND OR v_payment.status NOT IN ('verified', 'partially_refunded', 'refunded') THEN
    RAISE EXCEPTION 'Settled payment was not found';
  END IF;

  INSERT INTO public.payment_refunds (refund_id, payment_record_id, payment_id, user_id, amount, currency)
  VALUES (p_refund_id, v_payment.id, v_payment.payment_id, v_payment.user_id, p_amount, v_payment.currency)
  ON CONFLICT (refund_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NULL THEN
    SELECT *
    INTO v_existing
    FROM public.payment_refunds
    WHERE refund_id = p_refund_id;

    IF v_existing.payment_id <> p_payment_id OR v_existing.amount <> p_amount THEN
      RAISE EXCEPTION 'Refund id is already associated with different details';
    END IF;

    SELECT COALESCE(SUM(amount), 0)::INTEGER
    INTO v_total_refunded
    FROM public.payment_refunds
    WHERE payment_id = p_payment_id;

    v_status := CASE WHEN v_total_refunded >= v_payment.amount THEN 'refunded' ELSE 'partially_refunded' END;
    refunded := v_status = 'refunded';
    status := v_status;
    refund_amount := v_total_refunded;
    idempotent := true;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT COALESCE(SUM(amount), 0)::INTEGER
  INTO v_total_refunded
  FROM public.payment_refunds
  WHERE payment_id = p_payment_id;

  IF v_total_refunded > v_payment.amount THEN
    RAISE EXCEPTION 'Refund total exceeds the captured payment amount';
  END IF;

  v_status := CASE WHEN v_total_refunded = v_payment.amount THEN 'refunded' ELSE 'partially_refunded' END;

  UPDATE public.payments
  SET status = v_status,
      refund_id = p_refund_id,
      refunded_at = NOW(),
      updated_at = NOW()
  WHERE id = v_payment.id;

  IF v_status = 'refunded' THEN
    UPDATE public.users AS u
    SET plan = 'FREE',
        entitlement_tier = 'FREE',
        subscription_status = 'inactive',
        subscription_start_date = NULL,
        subscription_end_date = NULL,
        cancel_at_period_end = false,
        subscription_cancelled_at = NULL,
        updated_at = NOW()
    WHERE u.id = v_payment.user_id
      AND u.entitlement_tier = v_payment.plan_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.payments AS other_payment
        WHERE other_payment.user_id = v_payment.user_id
          AND other_payment.id <> v_payment.id
          AND other_payment.status = 'verified'
          AND (other_payment.refunded_at IS NULL OR other_payment.refunded_at > NOW())
      );
  END IF;

  refunded := v_status = 'refunded';
  status := v_status;
  refund_amount := v_total_refunded;
  idempotent := false;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.activate_verified_order(TEXT, TEXT, UUID, TEXT, INTEGER, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_verified_order(TEXT, TEXT, UUID, TEXT, INTEGER, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.record_payment_refund(TEXT, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_payment_refund(TEXT, TEXT, INTEGER)
  TO service_role;
