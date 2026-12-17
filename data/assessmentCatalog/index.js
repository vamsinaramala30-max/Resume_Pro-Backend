import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  DEFAULT_PROFICIENCY_THRESHOLDS,
} from './categories.js';
import { LANGUAGE_QUESTIONS } from './questionsLanguages.js';
import { WEB_BACKEND_QUESTIONS } from './questionsWebBackend.js';
import { AI_CLOUD_SECURITY_QUESTIONS } from './questionsAiCloudSecurity.js';
import { DESIGN_SOFT_QUESTIONS } from './questionsDesignSoft.js';
import { EXPANSION_LANGUAGES_QUESTIONS } from './questionsExpansionLanguages.js';
import { EXPANSION_WEB_BACKEND_QUESTIONS } from './questionsExpansionWebBackend.js';
import { EXPANSION_AI_CLOUD_SEC_QUESTIONS } from './questionsExpansionAiCloudSec.js';
import { EXPANSION_DESIGN_SOFT_QUESTIONS } from './questionsExpansionDesignSoft.js';
import { GENERAL_APTITUDE_QUESTIONS } from './questionsGeneralAptitude.js';
import { GENERAL_READINESS_QUESTIONS } from './questionsGeneralReadiness.js';

export const ASSESSMENT_QUESTIONS = [
  ...LANGUAGE_QUESTIONS,
  ...WEB_BACKEND_QUESTIONS,
  ...AI_CLOUD_SECURITY_QUESTIONS,
  ...DESIGN_SOFT_QUESTIONS,
  ...EXPANSION_LANGUAGES_QUESTIONS,
  ...EXPANSION_WEB_BACKEND_QUESTIONS,
  ...EXPANSION_AI_CLOUD_SEC_QUESTIONS,
  ...EXPANSION_DESIGN_SOFT_QUESTIONS,
  ...GENERAL_APTITUDE_QUESTIONS,
  ...GENERAL_READINESS_QUESTIONS,
];

const skillBySlug = new Map(SKILL_CATALOG.map((s) => [s.slug, s]));
const topicKeySet = new Set(SKILL_TOPICS.map((t) => `${t.skillSlug}:${t.slug}`));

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
  SKILL_CATALOG,
  SKILL_TOPICS,
  DEFAULT_PROFICIENCY_THRESHOLDS,
};
