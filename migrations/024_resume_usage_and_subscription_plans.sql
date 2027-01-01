-- Migration 024: Lifetime resume usage counter & owner-configurable subscription plans
-- Safe & idempotent: preserves all existing resumes and users.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Lifetime resume creation usage (deleting a resume does NOT restore free credits)
CREATE TABLE IF NOT EXISTS public.resume_usage (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  total_created INTEGER NOT NULL DEFAULT 0 CHECK (total_created >= 0),
  free_limit_override INTEGER CHECK (free_limit_override IS NULL OR free_limit_override >= 0),
  last_created_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS update_resume_usage_updated_at ON public.resume_usage;
CREATE TRIGGER update_resume_usage_updated_at
  BEFORE UPDATE ON public.resume_usage
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Backfill from existing resumes (including soft-deleted) without overwriting any existing counter
INSERT INTO public.resume_usage (user_id, total_created, last_created_at)
SELECT r.user_id, COUNT(*)::INTEGER, MAX(r.created_at)
FROM public.resumes r
GROUP BY r.user_id
ON CONFLICT (user_id) DO NOTHING;

-- 2. Owner-configurable subscription plans
CREATE TABLE IF NOT EXISTS public.subscription_plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  db_plan TEXT NOT NULL CHECK (db_plan IN ('FREE', 'PRO', 'TEAM')),
  billing_cycle TEXT NOT NULL CHECK (billing_cycle IN ('forever', 'monthly', 'yearly', 'custom')),
  duration_days INTEGER CHECK (duration_days IS NULL OR duration_days > 0),
  price_minor BIGINT NOT NULL DEFAULT 0 CHECK (price_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  max_resumes INTEGER CHECK (max_resumes IS NULL OR max_resumes >= 0),
  ai_daily_limit INTEGER NOT NULL DEFAULT 10 CHECK (ai_daily_limit >= 0),
  features JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS update_subscription_plans_updated_at ON public.subscription_plans;
CREATE TRIGGER update_subscription_plans_updated_at
  BEFORE UPDATE ON public.subscription_plans
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

INSERT INTO public.subscription_plans (id, name, db_plan, billing_cycle, duration_days, price_minor, currency, max_resumes, ai_daily_limit, features, is_active)
VALUES
  ('FREE', 'Starter', 'FREE', 'forever', NULL, 0, 'INR', 3, 10, '["3 lifetime resume creations","3 ATS-safe templates","PDF & print export","10 AI requests/day"]'::jsonb, true),
  ('PRO_MONTHLY', 'Pro Monthly', 'PRO', 'monthly', 30, 4900, 'INR', NULL, 150, '["Unlimited resumes","All Free + Premium templates","150 AI requests/day","Version history & restore"]'::jsonb, true),
  ('PRO_YEARLY', 'Pro Yearly', 'PRO', 'yearly', 365, 49900, 'INR', NULL, 150, '["Everything in Pro Monthly for 12 months","Unlimited resumes","150 AI requests/day"]'::jsonb, true)
ON CONFLICT (id) DO NOTHING;

-- 3. User subscriptions (supports Razorpay, manual payment approval, and owner grants)
CREATE TABLE IF NOT EXISTS public.user_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES public.subscription_plans(id),
  source TEXT NOT NULL CHECK (source IN ('razorpay', 'manual_payment', 'owner_grant', 'founder')),
  status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'revoked', 'canceled')),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  granted_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  revoked_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  admin_note TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_user_status
  ON public.user_subscriptions (user_id, status, expires_at DESC);

DROP TRIGGER IF EXISTS update_user_subscriptions_updated_at ON public.user_subscriptions;
CREATE TRIGGER update_user_subscriptions_updated_at
  BEFORE UPDATE ON public.user_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 4. RLS & Grants
ALTER TABLE public.resume_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_subscriptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.resume_usage FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_subscriptions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.subscription_plans FROM PUBLIC, anon;
GRANT SELECT ON public.subscription_plans TO authenticated;

DROP POLICY IF EXISTS "Service role manages resume usage" ON public.resume_usage;
CREATE POLICY "Service role manages resume usage"
  ON public.resume_usage FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Service role manages subscription plans" ON public.subscription_plans;
CREATE POLICY "Service role manages subscription plans"
  ON public.subscription_plans FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated users read active plans" ON public.subscription_plans;
CREATE POLICY "Authenticated users read active plans"
  ON public.subscription_plans FOR SELECT TO authenticated USING (is_active = true);

DROP POLICY IF EXISTS "Service role manages user subscriptions" ON public.user_subscriptions;
CREATE POLICY "Service role manages user subscriptions"
  ON public.user_subscriptions FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMIT;
