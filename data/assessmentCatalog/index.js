import {
  SKILL_CATEGORIES,
  SKILL_CATALOG as BASE_SKILL_CATALOG,
  SKILL_TOPICS,
  DEFAULT_PROFICIENCY_THRESHOLDS,
  PROFESSIONAL_DOMAINS,
  PROFESSIONAL_ROLES,
  ROLE_SKILL_MAPPINGS,
} from './categories.js';
import { LANGUAGE_QUESTIONS } from './questionsLanguages.js';
import { WEB_BACKEND_QUESTIONS } from './questionsWebBackend.js';
import { AI_CLOUD_SECURITY_QUESTIONS } from './questionsAiCloudSecurity.js';
import { DESIGN_SOFT_QUESTIONS } from './questionsDesignSoft.js';
import { DOMAIN_QUESTIONS } from './questionsDomains.js';

export const ASSESSMENT_QUESTIONS = [
  ...LANGUAGE_QUESTIONS,
  ...WEB_BACKEND_QUESTIONS,
  ...AI_CLOUD_SECURITY_QUESTIONS,
  ...DESIGN_SOFT_QUESTIONS,
  ...DOMAIN_QUESTIONS,
];

const eligibleSkillSlugs = new Set(
  ASSESSMENT_QUESTIONS
    .filter((q) => q.isActive !== false && q.reviewStatus === 'reviewed')
    .map((q) => q.skillSlug)
);

export const SKILL_CATALOG = BASE_SKILL_CATALOG.map((s) => ({
  ...s,
  assessmentEligible: eligibleSkillSlugs.has(s.slug),
}));

const skillBySlug = new Map(SKILL_CATALOG.map((s) => [s.slug, s]));
const topicKeySet = new Set(SKILL_TOPICS.map((t) => `${t.skillSlug}:${t.slug}`));
const roleBySlug = new Map(PROFESSIONAL_ROLES.map((r) => [r.slug, r]));
const domainBySlug = new Map(PROFESSIONAL_DOMAINS.map((d) => [d.slug, d]));

for (const s of SKILL_CATALOG) {
  if (!domainBySlug.has(s.domainSlug)) {
    throw new Error(`Skill ${s.slug} references unknown domainSlug ${s.domainSlug}`);
  }
}
for (const m of ROLE_SKILL_MAPPINGS) {
  if (!roleBySlug.has(m.roleSlug)) {
    throw new Error(`Role mapping references unknown roleSlug ${m.roleSlug}`);
  }
  if (!skillBySlug.has(m.skillSlug)) {
    throw new Error(`Role mapping for ${m.roleSlug} references unknown skillSlug ${m.skillSlug}`);
  }
}

// Structural self-check at module load to catch broken keys or orphaned topic/skill links immediately
const seenQuestionIds = new Set();
const seenQuestionKeys = new Set();
for (const q of ASSESSMENT_QUESTIONS) {
  if (seenQuestionIds.has(q.id)) {
    throw new Error(`Duplicate question UUID detected for key ${q.key}`);
  }
  if (seenQuestionKeys.has(q.key)) {
    throw new Error(`Duplicate question key detected: ${q.key}`);
  }
  if (!skillBySlug.has(q.skillSlug)) {
    throw new Error(`Question ${q.key} references unknown skillSlug ${q.skillSlug}`);
  }
  if (!topicKeySet.has(`${q.skillSlug}:${q.topicSlug}`)) {
    throw new Error(`Question ${q.key} references unknown topic ${q.skillSlug}:${q.topicSlug}`);
  }
  seenQuestionIds.add(q.id);
  seenQuestionKeys.add(q.key);
}

export {
  SKILL_CATEGORIES,
  SKILL_TOPICS,
  DEFAULT_PROFICIENCY_THRESHOLDS,
  PROFESSIONAL_DOMAINS,
  PROFESSIONAL_ROLES,
  ROLE_SKILL_MAPPINGS,
};
