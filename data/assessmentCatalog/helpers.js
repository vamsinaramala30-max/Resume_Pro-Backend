import crypto from 'crypto';
import {
  buildLearningPacketForQuestion,
  computeQuestionContentHash,
} from './learningResources.js';

function withCatalogMetadata(base, extra = {}) {
  const merged = {
    ...base,
    track: extra.track || base.track || 'skill',
    sourceTitle: extra.sourceTitle || '',
    sourceUrl: extra.sourceUrl || '',
    publishedAt: extra.publishedAt || null,
    verifiedAt: extra.verifiedAt || null,
    expiresAt: extra.expiresAt || null,
    isTimeSensitive: Boolean(extra.isTimeSensitive),
  };
  const packet = buildLearningPacketForQuestion({ ...merged, ...extra });
  return {
    ...merged,
    distractorRationales: packet.distractorRationales,
    conceptSummary: packet.conceptSummary,
    commonMistakes: packet.commonMistakes,
    practicalExample: packet.practicalExample,
    practiceQuestion: packet.practiceQuestion,
    learningResources: packet.learningResources,
    contentHash: computeQuestionContentHash(merged),
  };
}

/**
 * Generates a deterministic RFC-4122 UUID-formatted identifier from a stable key.
 * Ensures SQL seed migrations, runtime lookups, and tests share identical valid UUIDs.
 */
export function deterministicUuid(seedKey) {
  const hash = crypto.createHash('sha256').update(String(seedKey)).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4 shape
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 1
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function makeMcq({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  codeSnippet = '',
  language = '',
  options,
  correctOptionId,
  explanation,
  scoringWeight = 1.0,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'mcq',
      prompt,
      codeSnippet,
      language,
      options: options.map(([id, text]) => ({ id, text })),
      answerKey: { correctOptionId },
      evaluationConfig: { responseFormat: 'single_choice' },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}

export function makeMultiSelect({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  codeSnippet = '',
  language = '',
  options,
  correctOptionIds,
  explanation,
  scoringWeight = 1.25,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'multi_select',
      prompt,
      codeSnippet,
      language,
      options: options.map(([id, text]) => ({ id, text })),
      answerKey: { correctOptionIds },
      evaluationConfig: { responseFormat: 'multi_choice', minSelect: 1 },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}

export function makeScenario({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  codeSnippet = '',
  language = '',
  options,
  correctOptionId,
  explanation,
  scoringWeight = 1.25,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'scenario',
      prompt,
      codeSnippet,
      language,
      options: options.map(([id, text]) => ({ id, text })),
      answerKey: { correctOptionId },
      evaluationConfig: { responseFormat: 'single_choice' },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}

export function makeConceptual({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  codeSnippet = '',
  language = '',
  placeholder = 'Write a clear, practical explanation covering the key mechanisms and trade-offs...',
  minLength = 25,
  rubricChecks,
  referenceAnswer,
  explanation,
  scoringWeight = 1.5,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'conceptual',
      prompt,
      codeSnippet,
      language,
      options: [],
      answerKey: {
        referenceAnswer,
        rubricCriteriaCount: rubricChecks.length,
      },
      evaluationConfig: {
        responseFormat: 'written_explanation',
        minLength,
        placeholder,
        rubricChecks,
      },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}

export function makeCoding({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  starterCode,
  language,
  rubricChecks,
  referenceSolution,
  explanation,
  scoringWeight = 2.0,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'coding',
      prompt,
      codeSnippet: starterCode,
      language,
      options: [],
      answerKey: {
        referenceSolution,
        rubricCriteriaCount: rubricChecks.length,
      },
      evaluationConfig: {
        responseFormat: 'code',
        language,
        starterCode,
        rubricChecks,
      },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}

export function makeDebugging({
  key,
  skillSlug,
  topicSlug,
  difficulty,
  prompt,
  buggyCode,
  language,
  rubricChecks,
  referenceSolution,
  explanation,
  scoringWeight = 1.75,
  ...extra
}) {
  return withCatalogMetadata(
    {
      id: deterministicUuid(`question:${key}`),
      key,
      skillId: deterministicUuid(`skill:${skillSlug}`),
      skillSlug,
      topicId: deterministicUuid(`topic:${skillSlug}:${topicSlug}`),
      topicSlug,
      difficulty,
      questionType: 'debugging',
      prompt,
      codeSnippet: buggyCode,
      language,
      options: [],
      answerKey: {
        referenceSolution,
        rubricCriteriaCount: rubricChecks.length,
      },
      evaluationConfig: {
        responseFormat: 'code',
        language,
        starterCode: buggyCode,
        rubricChecks,
      },
      explanation,
      scoringWeight,
      questionVersion: 1,
      reviewStatus: 'reviewed',
      isActive: true,
    },
    extra
  );
}
