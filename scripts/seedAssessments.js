import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';

function pgQuote(str) {
  const s = String(str ?? '');
  return `'${s.replace(/'/g, "''")}'`;
}

function pgJsonb(val) {
  return `${pgQuote(JSON.stringify(val))}::jsonb`;
}

function pgQuoteNullable(str) {
  if (str === null || str === undefined || str === '') return 'NULL';
  return pgQuote(str);
}

function pgJsonbNullable(val) {
  if (val === null || val === undefined) return 'NULL';
  return pgJsonb(val);
}

export function buildSeedSql() {
  const lines = [
    '-- ============================================================================',
    '-- Migration 015: Seed Phase 4 Expanded Skill & General Readiness Question Bank',
    '-- ============================================================================',
    '-- Prerequisite: 010_skill_assessment_engine.sql .. 014_career_intelligence_phase4.sql',
    '-- Safe & Idempotent: Upserts catalog metadata, General Readiness modules, and',
    '-- 759 reviewed questions without disturbing historical user attempts or results.',
    `-- Generated counts: ${SKILL_CATEGORIES.length} categories, ${SKILL_CATALOG.length} modules/skills, ${SKILL_TOPICS.length} topics, ${ASSESSMENT_QUESTIONS.length} questions`,
    '-- ============================================================================',
    '',
    'BEGIN;',
    '',
    '-- 1) Skill & Readiness Categories',
  ];

  for (const c of SKILL_CATEGORIES) {
    lines.push(
      `INSERT INTO public.skill_categories (id, slug, name, kind, track, description, display_order, is_active)\n` +
        `VALUES (${pgQuote(c.id)}, ${pgQuote(c.slug)}, ${pgQuote(c.name)}, ${pgQuote(c.kind)}, ${pgQuote(c.track || 'skill')}, ${pgQuote(c.description)}, ${c.displayOrder}, ${c.isActive})\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  kind = EXCLUDED.kind,\n` +
        `  track = EXCLUDED.track,\n` +
        `  description = EXCLUDED.description,\n` +
        `  display_order = EXCLUDED.display_order,\n` +
        `  is_active = EXCLUDED.is_active,\n` +
        `  updated_at = NOW();`
    );
  }

  lines.push('', '-- 2) Skill & General Readiness Catalog');
  for (const s of SKILL_CATALOG) {
    lines.push(
      `INSERT INTO public.skill_catalog (\n` +
        `  id, slug, name, category_id, skill_kind, track, description, topics,\n` +
        `  supported_question_types, supported_difficulties, default_time_limit_seconds,\n` +
        `  default_question_count, passing_score_percent, proficiency_thresholds,\n` +
        `  retake_cooldown_minutes, assessment_version, is_active, display_order\n` +
        `) VALUES (\n` +
        `  ${pgQuote(s.id)}, ${pgQuote(s.slug)}, ${pgQuote(s.name)}, ${pgQuote(s.categoryId)}, ${pgQuote(s.skillKind)}, ${pgQuote(s.track || 'skill')},\n` +
        `  ${pgQuote(s.description)}, ${pgJsonb(s.topics)}, ${pgJsonb(s.supportedQuestionTypes)},\n` +
        `  ${pgJsonb(s.supportedDifficulties)}, ${s.defaultTimeLimitSeconds}, ${s.defaultQuestionCount},\n` +
        `  ${s.passingScorePercent}, ${pgJsonb(s.proficiencyThresholds)}, ${s.retakeCooldownMinutes},\n` +
        `  ${s.assessmentVersion}, ${s.isActive}, ${s.displayOrder}\n` +
        `)\n` +
        `ON CONFLICT (slug) DO UPDATE SET\n` +
        `  name = EXCLUDED.name,\n` +
        `  category_id = EXCLUDED.category_id,\n` +
        `  skill_kind = EXCLUDED.skill_kind,\n` +
        `  track = EXCLUDED.track,\n` +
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
        `  id, skill_id, topic_id, topic_slug, difficulty, question_type, track,\n` +
        `  prompt, code_snippet, language, options, answer_key, evaluation_config,\n` +
        `  explanation, distractor_rationales, concept_summary, common_mistakes,\n` +
        `  practical_example, practice_question, learning_resources,\n` +
        `  source_title, source_url, published_at, verified_at, expires_at, is_time_sensitive, content_hash,\n` +
        `  scoring_weight, question_version, review_status, is_active\n` +
        `) VALUES (\n` +
        `  ${pgQuote(q.id)}, ${pgQuote(q.skillId)}, ${pgQuote(q.topicId)}, ${pgQuote(q.topicSlug)},\n` +
        `  ${pgQuote(q.difficulty)}, ${pgQuote(q.questionType)}, ${pgQuote(q.track || 'skill')},\n` +
        `  ${pgQuote(q.prompt)}, ${pgQuote(q.codeSnippet)}, ${pgQuote(q.language)},\n` +
        `  ${pgJsonb(q.options)}, ${pgJsonb(q.answerKey)}, ${pgJsonb(q.evaluationConfig)},\n` +
        `  ${pgQuote(q.explanation)}, ${pgJsonb(q.distractorRationales || {})}, ${pgQuote(q.conceptSummary || '')},\n` +
        `  ${pgJsonb(q.commonMistakes || [])}, ${pgQuote(q.practicalExample || '')}, ${pgJsonbNullable(q.practiceQuestion)},\n` +
        `  ${pgJsonb(q.learningResources || [])}, ${pgQuote(q.sourceTitle || '')}, ${pgQuote(q.sourceUrl || '')},\n` +
        `  ${pgQuoteNullable(q.publishedAt)}, ${pgQuoteNullable(q.verifiedAt)}, ${pgQuoteNullable(q.expiresAt)},\n` +
        `  ${Boolean(q.isTimeSensitive)}, ${pgQuote(q.contentHash || '')},\n` +
        `  ${q.scoringWeight}, ${q.questionVersion}, ${pgQuote(q.reviewStatus)}, ${q.isActive}\n` +
        `)\n` +
        `ON CONFLICT (id) DO UPDATE SET\n` +
        `  skill_id = EXCLUDED.skill_id,\n` +
        `  topic_id = EXCLUDED.topic_id,\n` +
        `  topic_slug = EXCLUDED.topic_slug,\n` +
        `  difficulty = EXCLUDED.difficulty,\n` +
        `  question_type = EXCLUDED.question_type,\n` +
        `  track = EXCLUDED.track,\n` +
        `  prompt = EXCLUDED.prompt,\n` +
        `  code_snippet = EXCLUDED.code_snippet,\n` +
        `  language = EXCLUDED.language,\n` +
        `  options = EXCLUDED.options,\n` +
        `  answer_key = EXCLUDED.answer_key,\n` +
        `  evaluation_config = EXCLUDED.evaluation_config,\n` +
        `  explanation = EXCLUDED.explanation,\n` +
        `  distractor_rationales = EXCLUDED.distractor_rationales,\n` +
        `  concept_summary = EXCLUDED.concept_summary,\n` +
        `  common_mistakes = EXCLUDED.common_mistakes,\n` +
        `  practical_example = EXCLUDED.practical_example,\n` +
        `  practice_question = EXCLUDED.practice_question,\n` +
        `  learning_resources = EXCLUDED.learning_resources,\n` +
        `  source_title = EXCLUDED.source_title,\n` +
        `  source_url = EXCLUDED.source_url,\n` +
        `  published_at = EXCLUDED.published_at,\n` +
        `  verified_at = EXCLUDED.verified_at,\n` +
        `  expires_at = EXCLUDED.expires_at,\n` +
        `  is_time_sensitive = EXCLUDED.is_time_sensitive,\n` +
        `  content_hash = EXCLUDED.content_hash,\n` +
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
      track: c.track || 'skill',
      description: c.description,
      display_order: c.displayOrder,
      is_active: c.isActive,
    })),
    { onConflict: 'slug' }
  );
  if (catErr) throw catErr;

  const { error: skillErr } = await supabaseAdmin.from('skill_catalog').upsert(
    SKILL_CATALOG.map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      category_id: s.categoryId,
      skill_kind: s.skillKind,
      track: s.track || 'skill',
      description: s.description,
      topics: s.topics,
      supported_question_types: s.supportedQuestionTypes,
      supported_difficulties: s.supportedDifficulties,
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
      track: q.track || 'skill',
      prompt: q.prompt,
      code_snippet: q.codeSnippet,
      language: q.language,
      options: q.options,
      answer_key: q.answerKey,
      evaluation_config: q.evaluationConfig,
      explanation: q.explanation,
      distractor_rationales: q.distractorRationales || {},
      concept_summary: q.conceptSummary || '',
      common_mistakes: q.commonMistakes || [],
      practical_example: q.practicalExample || '',
      practice_question: q.practiceQuestion || null,
      learning_resources: q.learningResources || [],
      source_title: q.sourceTitle || '',
      source_url: q.sourceUrl || '',
      published_at: q.publishedAt || null,
      verified_at: q.verifiedAt || null,
      expires_at: q.expiresAt || null,
      is_time_sensitive: Boolean(q.isTimeSensitive),
      content_hash: q.contentHash || '',
      scoring_weight: q.scoringWeight,
      question_version: q.questionVersion,
      review_status: q.reviewStatus,
      is_active: q.isActive,
    })),
    { onConflict: 'id' }
  );
  if (qErr) throw qErr;

  return {
    categories: SKILL_CATEGORIES.length,
    skills: SKILL_CATALOG.length,
    topics: SKILL_TOPICS.length,
    questions: ASSESSMENT_QUESTIONS.length,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2] || '--generate-sql';
  if (mode === '--generate-sql') {
    const outPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations/015_seed_phase4_catalog_and_questions.sql');
    fs.writeFileSync(outPath, buildSeedSql(), 'utf8');
    console.log(`Generated ${outPath}: ${SKILL_CATEGORIES.length} categories, ${SKILL_CATALOG.length} skills, ${SKILL_TOPICS.length} topics, ${ASSESSMENT_QUESTIONS.length} questions.`);
  } else if (mode === '--apply') {
    await import('../config/env.js');
    const { default: supabaseAdmin } = await import('../config/supabase.js');
    const counts = await seedAssessmentsIntoSupabase(supabaseAdmin);
    console.log('Seeded assessments into Supabase:', counts);
  }
}
