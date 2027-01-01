import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
  PROFESSIONAL_DOMAINS,
  PROFESSIONAL_ROLES,
  ROLE_SKILL_MAPPINGS,
} from '../data/assessmentCatalog/index.js';

function pgQuote(str) {
  const s = String(str ?? '');
  return `'${s.replace(/'/g, "''")}'`;
}

function pgJsonb(val) {
  return `${pgQuote(JSON.stringify(val))}::jsonb`;
}

export function buildSeedSql() {
  const lines = [
    '-- ============================================================================',
    '-- Migration 011: Seed Scalable Skill Catalog, Topics & Reviewed Question Bank',
    '-- ============================================================================',
    '-- Prerequisite: 010_skill_assessment_engine.sql',
    '-- Safe & Idempotent: Upserts catalog metadata & reviewed question bank without',
    '-- disturbing any user assessments, attempts, or historical results.',
    `-- Generated counts: ${SKILL_CATEGORIES.length} categories, ${SKILL_CATALOG.length} skills, ${SKILL_TOPICS.length} topics, ${ASSESSMENT_QUESTIONS.length} questions`,
    '-- ============================================================================',
    '',
    'BEGIN;',
    '',
    '-- 1) Skill Categories',
  ];

  for (const c of SKILL_CATEGORIES) {
    lines.push(
      `INSERT INTO public.skill_categories (id, slug, name, kind, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(c.id)}, ${pgQuote(c.slug)}, ${pgQuote(c.name)}, ${pgQuote(c.kind)}, ${pgQuote(c.description)}, ${c.displayOrder}, ${c.isActive})\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  kind = EXCLUDED.kind,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 2) Skill Catalog');
  for (const s of SKILL_CATALOG) {
    lines.push(
      `INSERT INTO public.skill_catalog (\n` +
        `  id, slug, name, category_id, skill_kind, description, topics,\n` +
        `  supported_question_types, supported_difficulties, default_time_limit_seconds,\n` +
        `  default_question_count, passing_score_percent, proficiency_thresholds,\n` +
        `  retake_cooldown_minutes, assessment_version, is_active, display_order\n` +
        `) VALUES (\n` +
        `  ${pgQuote(s.id)}, ${pgQuote(s.slug)}, ${pgQuote(s.name)}, ${pgQuote(s.categoryId)}, ${pgQuote(s.skillKind)},\n` +
        `  ${pgQuote(s.description)}, ${pgJsonb(s.topics)}, ${pgJsonb(s.supportedQuestionTypes)},\n` +
        `  ${pgJsonb(s.supportedDifficulties)}, ${s.defaultTimeLimitSeconds}, ${s.defaultQuestionCount},\n` +
        `  ${s.passingScorePercent}, ${pgJsonb(s.proficiencyThresholds)}, ${s.retakeCooldownMinutes},\n` +
        `  ${s.assessmentVersion}, ${s.isActive}, ${s.displayOrder}\n` +
        `)\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  category_id = EXCLUDED.category_id,\n` +
        `  skill_kind = EXCLUDED.skill_kind,\n` +
        `  description = EXCLUDED.description,\n` +
        `  topics = EXCLUDED.topics,\n` +
        `  supported_question_types = EXCLUDED.supported_question_types,\n` +
        `  supported_difficulties = EXCLUDED.supported_difficulties,\n` +
        `  default_time_limit_seconds = EXCLUDED.default_time_limit_seconds,\n` +
        `  default_question_count = EXCLUDED.default_question_count,\n` +
        `  passing_score_percent = EXCLUDED.passing_score_percent,\n` +
        `  proficiency_thresholds = EXCLUDED.proficiency_thresholds,\n` +
        `  retake_cooldown_minutes = EXCLUDED.retake_cooldown_minutes,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 3) Skill Topics');
  for (const t of SKILL_TOPICS) {
    lines.push(
      `INSERT INTO public.skill_topics (id, skill_id, slug, name, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(t.id)}, ${pgQuote(t.skillId)}, ${pgQuote(t.slug)}, ${pgQuote(t.name)}, ${pgQuote(t.description)}, ${t.displayOrder}, ${t.isActive})\n` +
        `ON CONFLICT (skill_id, slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 4) Reviewed Assessment Question Bank');
  for (const q of ASSESSMENT_QUESTIONS) {
    lines.push(
      `INSERT INTO public.assessment_questions (\n` +
        `  id, skill_id, topic_id, topic_slug, difficulty, question_type,\n` +
        `  prompt, code_snippet, language, options, answer_key, evaluation_config,\n` +
        `  explanation, scoring_weight, question_version, review_status, is_active\n` +
        `) VALUES (\n` +
        `  ${pgQuote(q.id)}, ${pgQuote(q.skillId)}, ${pgQuote(q.topicId)}, ${pgQuote(q.topicSlug)},\n` +
        `  ${pgQuote(q.difficulty)}, ${pgQuote(q.questionType)}, ${pgQuote(q.prompt)}, ${pgQuote(q.codeSnippet)},\n` +
        `  ${pgQuote(q.language)}, ${pgJsonb(q.options)}, ${pgJsonb(q.answerKey)}, ${pgJsonb(q.evaluationConfig)},\n` +
        `  ${pgQuote(q.explanation)}, ${q.scoringWeight}, ${q.questionVersion}, ${pgQuote(q.reviewStatus)}, ${q.isActive}\n` +
        `)\n` +
        `ON CONFLICT (id) DO UPDATE SET\n` +
        `  skill_id = EXCLUDED.skill_id,\n` +
        `  topic_id = EXCLUDED.topic_id,\n` +
        `  topic_slug = EXCLUDED.topic_slug,\n` +
        `  difficulty = EXCLUDED.difficulty,\n` +
        `  question_type = EXCLUDED.question_type,\n` +
        `  prompt = EXCLUDED.prompt,\n` +
        `  code_snippet = EXCLUDED.code_snippet,\n` +
        `  language = EXCLUDED.language,\n` +
        `  options = EXCLUDED.options,\n` +
        `  answer_key = EXCLUDED.answer_key,\n` +
        `  evaluation_config = EXCLUDED.evaluation_config,\n` +
        `  explanation = EXCLUDED.explanation,\n` +
        `  scoring_weight = EXCLUDED.scoring_weight,\n` +
        `  question_version = EXCLUDED.question_version,\n` +
        `  review_status = EXCLUDED.review_status,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', 'COMMIT;', '', "NOTIFY pgrst, 'reload schema';", '');
  return lines.join('\n');
}

export function buildTaxonomySeedSql() {
  const lines = [
    '-- ============================================================================',
    '-- Migration 018: Seed Expanded Skill Taxonomy, Domains, Roles & Mappings',
    '-- ============================================================================',
    '-- Prerequisite: 017_skill_taxonomy_and_role_mapping.sql',
    '-- Safe & Idempotent: Upserts domains, categories, skills, topics, roles,',
    '-- role-skill mappings, and reviewed questions without disturbing any user data.',
    `-- Generated counts: ${PROFESSIONAL_DOMAINS.length} domains, ${PROFESSIONAL_ROLES.length} roles, ${SKILL_CATEGORIES.length} categories, ${SKILL_CATALOG.length} skills, ${ROLE_SKILL_MAPPINGS.length} role mappings, ${ASSESSMENT_QUESTIONS.length} questions`,
    '-- ============================================================================',
    '',
    'BEGIN;',
    '',
    '-- 1) Professional Domains',
  ];

  for (const d of PROFESSIONAL_DOMAINS) {
    lines.push(
      `INSERT INTO public.professional_domains (id, slug, name, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(d.id)}, ${pgQuote(d.slug)}, ${pgQuote(d.name)}, ${pgQuote(d.description)}, ${d.displayOrder}, ${d.isActive})\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 2) Skill Categories');
  for (const c of SKILL_CATEGORIES) {
    lines.push(
      `INSERT INTO public.skill_categories (id, slug, name, kind, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(c.id)}, ${pgQuote(c.slug)}, ${pgQuote(c.name)}, ${pgQuote(c.kind)}, ${pgQuote(c.description)}, ${c.displayOrder}, ${c.isActive})\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  kind = EXCLUDED.kind,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 3) Expanded Skill Catalog');
  for (const s of SKILL_CATALOG) {
    lines.push(
      `INSERT INTO public.skill_catalog (\n` +
        `  id, slug, name, category_id, domain_slug, skill_kind, description, topics,\n` +
        `  supported_question_types, supported_difficulties, difficulty_levels, assessment_eligible,\n` +
        `  default_time_limit_seconds, default_question_count, passing_score_percent,\n` +
        `  proficiency_thresholds, retake_cooldown_minutes, assessment_version, is_active, display_order\n` +
        `) VALUES (\n` +
        `  ${pgQuote(s.id)}, ${pgQuote(s.slug)}, ${pgQuote(s.name)}, ${pgQuote(s.categoryId)}, ${pgQuote(s.domainSlug)},\n` +
        `  ${pgQuote(s.skillKind)}, ${pgQuote(s.description)}, ${pgJsonb(s.topics)}, ${pgJsonb(s.supportedQuestionTypes)},\n` +
        `  ${pgJsonb(s.supportedDifficulties)}, ${pgJsonb(s.difficultyLevels || s.supportedDifficulties)}, ${Boolean(s.assessmentEligible)},\n` +
        `  ${s.defaultTimeLimitSeconds}, ${s.defaultQuestionCount}, ${s.passingScorePercent},\n` +
        `  ${pgJsonb(s.proficiencyThresholds)}, ${s.retakeCooldownMinutes}, ${s.assessmentVersion}, ${s.isActive}, ${s.displayOrder}\n` +
        `)\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  category_id = EXCLUDED.category_id,\n` +
        `  domain_slug = EXCLUDED.domain_slug,\n` +
        `  skill_kind = EXCLUDED.skill_kind,\n` +
        `  description = EXCLUDED.description,\n` +
        `  topics = EXCLUDED.topics,\n` +
        `  supported_question_types = EXCLUDED.supported_question_types,\n` +
        `  supported_difficulties = EXCLUDED.supported_difficulties,\n` +
        `  difficulty_levels = EXCLUDED.difficulty_levels,\n` +
        `  assessment_eligible = EXCLUDED.assessment_eligible,\n` +
        `  default_time_limit_seconds = EXCLUDED.default_time_limit_seconds,\n` +
        `  default_question_count = EXCLUDED.default_question_count,\n` +
        `  passing_score_percent = EXCLUDED.passing_score_percent,\n` +
        `  proficiency_thresholds = EXCLUDED.proficiency_thresholds,\n` +
        `  retake_cooldown_minutes = EXCLUDED.retake_cooldown_minutes,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 4) Skill Topics');
  for (const t of SKILL_TOPICS) {
    lines.push(
      `INSERT INTO public.skill_topics (id, skill_id, slug, name, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(t.id)}, ${pgQuote(t.skillId)}, ${pgQuote(t.slug)}, ${pgQuote(t.name)}, ${pgQuote(t.description)}, ${t.displayOrder}, ${t.isActive})\n` +
        `ON CONFLICT (skill_id, slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 5) Professional Roles');
  for (const r of PROFESSIONAL_ROLES) {
    lines.push(
      `INSERT INTO public.professional_roles (id, domain_id, slug, name, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(r.id)}, ${pgQuote(r.domainId)}, ${pgQuote(r.slug)}, ${pgQuote(r.name)}, ${pgQuote(r.description)}, ${r.displayOrder}, ${r.isActive})\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  domain_id = EXCLUDED.domain_id,\n` +
        `  name = EXCLUDED.name,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 6) Role-to-Skill Mappings');
  for (const m of ROLE_SKILL_MAPPINGS) {
    lines.push(
      `INSERT INTO public.role_skill_mappings (id, role_id, skill_id, skill_kind, priority, recommended_difficulty, display_order, is_active)\n` +
        `VALUES (${pgQuote(m.id)}, ${pgQuote(m.roleId)}, ${pgQuote(m.skillId)}, ${pgQuote(m.skillKind)}, ${pgQuote(m.priority)}, ${pgQuote(m.recommendedDifficulty)}, ${m.displayOrder}, ${m.isActive})\n` +
        `ON CONFLICT (role_id, skill_id) DO UPDATE SET\n` +
        `  skill_kind = EXCLUDED.skill_kind,\n` +
        `  priority = EXCLUDED.priority,\n` +
        `  recommended_difficulty = EXCLUDED.recommended_difficulty,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 7) Reviewed Assessment Question Bank');
  for (const q of ASSESSMENT_QUESTIONS) {
    lines.push(
      `INSERT INTO public.assessment_questions (\n` +
        `  id, skill_id, topic_id, topic_slug, difficulty, question_type,\n` +
        `  prompt, code_snippet, language, options, answer_key, evaluation_config,\n` +
        `  explanation, scoring_weight, question_version, review_status, is_active\n` +
        `) VALUES (\n` +
        `  ${pgQuote(q.id)}, ${pgQuote(q.skillId)}, ${pgQuote(q.topicId)}, ${pgQuote(q.topicSlug)},\n` +
        `  ${pgQuote(q.difficulty)}, ${pgQuote(q.questionType)}, ${pgQuote(q.prompt)}, ${pgQuote(q.codeSnippet)},\n` +
        `  ${pgQuote(q.language)}, ${pgJsonb(q.options)}, ${pgJsonb(q.answerKey)}, ${pgJsonb(q.evaluationConfig)},\n` +
        `  ${pgQuote(q.explanation)}, ${q.scoringWeight}, ${q.questionVersion}, ${pgQuote(q.reviewStatus)}, ${q.isActive}\n` +
        `)\n` +
        `ON CONFLICT (id) DO UPDATE SET\n` +
        `  skill_id = EXCLUDED.skill_id,\n` +
        `  topic_id = EXCLUDED.topic_id,\n` +
        `  topic_slug = EXCLUDED.topic_slug,\n` +
        `  difficulty = EXCLUDED.difficulty,\n` +
        `  question_type = EXCLUDED.question_type,\n` +
        `  prompt = EXCLUDED.prompt,\n` +
        `  code_snippet = EXCLUDED.code_snippet,\n` +
        `  language = EXCLUDED.language,\n` +
        `  options = EXCLUDED.options,\n` +
        `  answer_key = EXCLUDED.answer_key,\n` +
        `  evaluation_config = EXCLUDED.evaluation_config,\n` +
        `  explanation = EXCLUDED.explanation,\n` +
        `  scoring_weight = EXCLUDED.scoring_weight,\n` +
        `  question_version = EXCLUDED.question_version,\n` +
        `  review_status = EXCLUDED.review_status,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', 'COMMIT;', '', "NOTIFY pgrst, 'reload schema';", '');
  return lines.join('\n');
}

export async function seedAssessmentsIntoSupabase(supabaseAdmin) {
  if (!supabaseAdmin) throw new Error('Supabase admin client is required');

  const { error: catErr } = await supabaseAdmin.from('skill_categories').upsert(
    SKILL_CATEGORIES.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      kind: c.kind,
      description: c.description,
      display_order: c.displayOrder,
      is_active: c.isActive,
    })),
    { onConflict: 'slug' }
  );
  if (catErr) throw catErr;

  const { error: domErr } = await supabaseAdmin.from('professional_domains').upsert(
    PROFESSIONAL_DOMAINS.map((d) => ({
      id: d.id,
      slug: d.slug,
      name: d.name,
      description: d.description,
      display_order: d.displayOrder,
      is_active: d.isActive,
    })),
    { onConflict: 'slug' }
  );
  if (domErr) throw domErr;

  const { error: skillErr } = await supabaseAdmin.from('skill_catalog').upsert(
    SKILL_CATALOG.map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      category_id: s.categoryId,
      domain_slug: s.domainSlug,
      skill_kind: s.skillKind,
      description: s.description,
      topics: s.topics,
      supported_question_types: s.supportedQuestionTypes,
      supported_difficulties: s.supportedDifficulties,
      difficulty_levels: s.difficultyLevels || s.supportedDifficulties,
      assessment_eligible: Boolean(s.assessmentEligible),
      default_time_limit_seconds: s.defaultTimeLimitSeconds,
      default_question_count: s.defaultQuestionCount,
      passing_score_percent: s.passingScorePercent,
      proficiency_thresholds: s.proficiencyThresholds,
      retake_cooldown_minutes: s.retakeCooldownMinutes,
      assessment_version: s.assessmentVersion,
      is_active: s.isActive,
      display_order: s.displayOrder,
    })),
    { onConflict: 'slug' }
  );
  if (skillErr) throw skillErr;

  const { error: roleErr } = await supabaseAdmin.from('professional_roles').upsert(
    PROFESSIONAL_ROLES.map((r) => ({
      id: r.id,
      domain_id: r.domainId,
      slug: r.slug,
      name: r.name,
      description: r.description,
      display_order: r.displayOrder,
      is_active: r.isActive,
    })),
    { onConflict: 'slug' }
  );
  if (roleErr) throw roleErr;

  const { error: mapErr } = await supabaseAdmin.from('role_skill_mappings').upsert(
    ROLE_SKILL_MAPPINGS.map((m) => ({
      id: m.id,
      role_id: m.roleId,
      skill_id: m.skillId,
      skill_kind: m.skillKind,
      priority: m.priority,
      recommended_difficulty: m.recommendedDifficulty,
      display_order: m.displayOrder,
      is_active: m.isActive,
    })),
    { onConflict: 'role_id,skill_id' }
  );
  if (mapErr) throw mapErr;

  const { error: topicErr } = await supabaseAdmin.from('skill_topics').upsert(
    SKILL_TOPICS.map((t) => ({
      id: t.id,
      skill_id: t.skillId,
      slug: t.slug,
      name: t.name,
      description: t.description,
      display_order: t.displayOrder,
      is_active: t.isActive,
    })),
    { onConflict: 'skill_id,slug' }
  );
  if (topicErr) throw topicErr;

  const { error: qErr } = await supabaseAdmin.from('assessment_questions').upsert(
    ASSESSMENT_QUESTIONS.map((q) => ({
      id: q.id,
      skill_id: q.skillId,
      topic_id: q.topicId,
      topic_slug: q.topicSlug,
      difficulty: q.difficulty,
      question_type: q.questionType,
      prompt: q.prompt,
      code_snippet: q.codeSnippet,
      language: q.language,
      options: q.options,
      answer_key: q.answerKey,
      evaluation_config: q.evaluationConfig,
      explanation: q.explanation,
      scoring_weight: q.scoringWeight,
      question_version: q.questionVersion,
      review_status: q.reviewStatus,
      is_active: q.isActive,
    })),
    { onConflict: 'id' }
  );
  if (qErr) throw qErr;

  return {
    domains: PROFESSIONAL_DOMAINS.length,
    roles: PROFESSIONAL_ROLES.length,
    categories: SKILL_CATEGORIES.length,
    skills: SKILL_CATALOG.length,
    topics: SKILL_TOPICS.length,
    roleSkillMappings: ROLE_SKILL_MAPPINGS.length,
    questions: ASSESSMENT_QUESTIONS.length,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2] || '--generate-sql';
  if (mode === '--generate-sql') {
    const outPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/011_seed_skill_catalog_and_questions.sql');
    fs.writeFileSync(outPath, buildSeedSql(), 'utf8');
    console.log(`Generated ${outPath}: ${SKILL_CATEGORIES.length} categories, ${SKILL_CATALOG.length} skills, ${SKILL_TOPICS.length} topics, ${ASSESSMENT_QUESTIONS.length} questions.`);
  } else if (mode === '--generate-taxonomy-sql') {
    const outPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/018_seed_expanded_skill_taxonomy.sql');
    fs.writeFileSync(outPath, buildTaxonomySeedSql(), 'utf8');
    console.log(`Generated ${outPath}: ${PROFESSIONAL_DOMAINS.length} domains, ${PROFESSIONAL_ROLES.length} roles, ${SKILL_CATALOG.length} skills, ${ROLE_SKILL_MAPPINGS.length} role mappings.`);
  } else if (mode === '--apply') {
    await import('../config/env.js');
    const { default: supabaseAdmin } = await import('../config/supabase.js');
    const counts = await seedAssessmentsIntoSupabase(supabaseAdmin);
    console.log('Seeded assessments into Supabase:', counts);
  }
}
