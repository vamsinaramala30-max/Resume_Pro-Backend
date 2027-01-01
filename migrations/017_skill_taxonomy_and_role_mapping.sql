-- Migration 017: Scalable Skill Taxonomy, Professional Domains & Role-Based Skill Mapping
-- Safe & Idempotent: Preserves all existing skill_catalog rows, user_skill_requirements,
-- assessment_attempts, and assessment_results.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1) Extend career_profiles with professional_field
ALTER TABLE public.career_profiles
  ADD COLUMN IF NOT EXISTS professional_field TEXT NOT NULL DEFAULT '';

-- 2) Extend skill_catalog with domain_slug, assessment_eligible, and difficulty_levels
ALTER TABLE public.skill_catalog
  ADD COLUMN IF NOT EXISTS domain_slug TEXT NOT NULL DEFAULT 'software-development',
  ADD COLUMN IF NOT EXISTS assessment_eligible BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS difficulty_levels JSONB NOT NULL DEFAULT '["beginner","intermediate","advanced"]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_skill_catalog_domain_active
  ON public.skill_catalog(domain_slug, is_active, display_order);

-- 3) Professional Domains
CREATE TABLE IF NOT EXISTS public.professional_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_professional_domains_active_order
  ON public.professional_domains(is_active, display_order);

-- 4) Professional Roles (belonging to a domain)
CREATE TABLE IF NOT EXISTS public.professional_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id UUID NOT NULL REFERENCES public.professional_domains(id) ON DELETE CASCADE,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_professional_roles_domain_active
  ON public.professional_roles(domain_id, is_active, display_order);

-- 5) Role-to-Skill Mappings (technical + non-technical per role)
CREATE TABLE IF NOT EXISTS public.role_skill_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id UUID NOT NULL REFERENCES public.professional_roles(id) ON DELETE CASCADE,
  skill_id UUID NOT NULL REFERENCES public.skill_catalog(id) ON DELETE CASCADE,
  skill_kind TEXT NOT NULL DEFAULT 'technical' CHECK (skill_kind IN ('technical', 'non_technical')),
  priority TEXT NOT NULL DEFAULT 'recommended' CHECK (priority IN ('core', 'recommended')),
  recommended_difficulty TEXT NOT NULL DEFAULT 'comprehensive' CHECK (recommended_difficulty IN ('beginner', 'intermediate', 'advanced', 'comprehensive')),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (role_id, skill_id)
);
CREATE INDEX IF NOT EXISTS idx_role_skill_mappings_role_active
  ON public.role_skill_mappings(role_id, is_active, display_order);
CREATE INDEX IF NOT EXISTS idx_role_skill_mappings_skill_id
  ON public.role_skill_mappings(skill_id);

-- RLS Policies (Service role full access)
ALTER TABLE public.professional_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.professional_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.role_skill_mappings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'professional_domains'
      AND policyname = 'Service role manages professional domains'
  ) THEN
    CREATE POLICY "Service role manages professional domains"
      ON public.professional_domains FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'professional_roles'
      AND policyname = 'Service role manages professional roles'
  ) THEN
    CREATE POLICY "Service role manages professional roles"
      ON public.professional_roles FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'role_skill_mappings'
      AND policyname = 'Service role manages role skill mappings'
  ) THEN
    CREATE POLICY "Service role manages role skill mappings"
      ON public.role_skill_mappings FOR ALL
      USING (auth.jwt() ->> 'role' = 'service_role')
      WITH CHECK (auth.jwt() ->> 'role' = 'service_role');
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
