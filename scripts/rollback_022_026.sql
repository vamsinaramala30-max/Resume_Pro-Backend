-- Rollback Script for Migrations 022 through 026 (EMERGENCY USE ONLY)
-- WARNING: Dropping tables below will remove data created AFTER 022-026 were applied.
-- Existing pre-022 tables (users, resumes, career_profiles, payments, etc.) are preserved.

BEGIN;

-- Reverse 026 (notifications; keep storage buckets intact to avoid orphaning uploaded files)
DROP TABLE IF EXISTS public.notifications CASCADE;

-- Reverse 025 (manual payments & approvals)
DROP FUNCTION IF EXISTS public.reject_payment_request(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.approve_payment_request(UUID, UUID, TEXT);
DROP TABLE IF EXISTS public.payment_approvals CASCADE;
DROP TABLE IF EXISTS public.payment_requests CASCADE;

-- Reverse 024 (resume_usage & subscription_plans & user_subscriptions)
DROP TABLE IF EXISTS public.user_subscriptions CASCADE;
DROP TABLE IF EXISTS public.subscription_plans CASCADE;
DROP TABLE IF EXISTS public.resume_usage CASCADE;

-- Reverse 023 (onboarding & resume levels columns)
DROP INDEX IF EXISTS public.idx_resumes_user_level;
ALTER TABLE public.resumes
  DROP CONSTRAINT IF EXISTS resumes_resume_format_check,
  DROP CONSTRAINT IF EXISTS resumes_resume_level_check,
  DROP COLUMN IF EXISTS user_category,
  DROP COLUMN IF EXISTS resume_format,
  DROP COLUMN IF EXISTS resume_level;

ALTER TABLE public.career_profiles
  DROP CONSTRAINT IF EXISTS career_profiles_recommended_level_check,
  DROP CONSTRAINT IF EXISTS career_profiles_onboarding_status_check,
  DROP COLUMN IF EXISTS recommended_format,
  DROP COLUMN IF EXISTS recommended_level,
  DROP COLUMN IF EXISTS onboarding_answers,
  DROP COLUMN IF EXISTS onboarding_step,
  DROP COLUMN IF EXISTS onboarding_status,
  DROP COLUMN IF EXISTS user_category;

-- Reverse 022 (keep users.last_login to avoid breaking lib/db.js)
-- No destructive action needed for 022.

COMMIT;
