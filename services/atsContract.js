import { z } from 'zod';
import AppError from '../shared/errors/AppError.js';

export function computeAtsGrade(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 'F';
  if (n >= 90) return 'A+';
  if (n >= 80) return 'A';
  if (n >= 70) return 'B';
  if (n >= 60) return 'C';
  if (n >= 50) return 'D';
  return 'F';
}

const finiteScoreSchema = z.number().finite().min(0).max(100);

const keywordCoverageSchema = z
  .object({
    matchedCount: z.number().int().min(0).default(0),
    totalCount: z.number().int().min(0).default(0),
    percent: z.number().finite().min(0).max(100).nullable().default(null),
  })
  .default({ matchedCount: 0, totalCount: 0, percent: null });

const breakdownEntrySchema = z.object({
  score: z.number().finite().min(0),
  max: z.number().finite().min(0),
});

export const canonicalAtsReportSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  source: z.enum(['deterministic', 'ai']).default('deterministic'),
  atsScore: finiteScoreSchema,
  total: finiteScoreSchema,
  grade: z.string().min(1).max(4),
  structureScore: finiteScoreSchema,
  sectionCompletenessScore: finiteScoreSchema,
  formattingScore: finiteScoreSchema,
  readabilityScore: finiteScoreSchema,
  keywordRelevanceScore: finiteScoreSchema,
  keywordMatchScore: finiteScoreSchema.nullable().default(null),
  scoreExplanation: z.string().default(''),
  matchedKeywords: z.array(z.string()).default([]),
  missingKeywords: z.array(z.string()).default([]),
  assessedNotOnResumeMatches: z.array(z.record(z.string(), z.unknown())).default([]),
  relevantProjects: z.array(z.record(z.string(), z.unknown())).default([]),
  relevantExperience: z.array(z.record(z.string(), z.unknown())).default([]),
  keywordCoverage: keywordCoverageSchema,
  missingInformation: z.array(z.record(z.string(), z.unknown())).default([]),
  formattingIssues: z.array(z.record(z.string(), z.unknown())).default([]),
  sectionIssues: z.array(z.record(z.string(), z.unknown())).default([]),
  suggestions: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).default([]),
  criteriaBreakdown: z.array(z.record(z.string(), z.unknown())).default([]),
  readabilityMetrics: z.record(z.string(), z.unknown()).default({}),
  breakdown: z.record(z.string(), breakdownEntrySchema).default({}),
  disclaimer: z.string().default(''),
});

/**
 * Validates and normalizes an ATS diagnostic/AI report into one canonical contract
 * without ever fabricating scores.
 */
export function buildCanonicalAtsReport(rawReport, { source = 'deterministic' } = {}) {
  if (!rawReport || typeof rawReport !== 'object') {
    throw new AppError({
      statusCode: 502,
      code: 'ATS_INVALID_REPORT',
      message: 'ATS analyzer produced an empty report.',
      expose: true,
    });
  }

  const rawScore = Number(rawReport.atsScore ?? rawReport.total);
  if (!Number.isFinite(rawScore)) {
    throw new AppError({
      statusCode: 502,
      code: 'ATS_INVALID_REPORT',
      message: 'ATS analyzer failed to produce a valid numeric score.',
      expose: true,
    });
  }

  const clampedScore = Math.min(100, Math.max(0, Math.round(rawScore)));
  const safeNum = (val, fallback = 0) => {
    const num = Number(val);
    return Number.isFinite(num) ? Math.min(100, Math.max(0, Math.round(num))) : fallback;
  };

  const candidate = {
    schemaVersion: 1,
    source: source === 'ai' ? 'ai' : 'deterministic',
    atsScore: clampedScore,
    total: clampedScore,
    grade: typeof rawReport.grade === 'string' && rawReport.grade.trim() ? rawReport.grade.trim() : computeAtsGrade(clampedScore),
    structureScore: safeNum(rawReport.structureScore, clampedScore),
    sectionCompletenessScore: safeNum(rawReport.sectionCompletenessScore, clampedScore),
    formattingScore: safeNum(rawReport.formattingScore, clampedScore),
    readabilityScore: safeNum(rawReport.readabilityScore, clampedScore),
    keywordRelevanceScore: safeNum(rawReport.keywordRelevanceScore, 0),
    keywordMatchScore:
      rawReport.keywordMatchScore === null || rawReport.keywordMatchScore === undefined
        ? null
        : safeNum(rawReport.keywordMatchScore, 0),
    scoreExplanation: typeof rawReport.scoreExplanation === 'string' ? rawReport.scoreExplanation : '',
    matchedKeywords: Array.isArray(rawReport.matchedKeywords) ? rawReport.matchedKeywords.filter((k) => typeof k === 'string') : [],
    missingKeywords: Array.isArray(rawReport.missingKeywords) ? rawReport.missingKeywords.filter((k) => typeof k === 'string') : [],
    assessedNotOnResumeMatches: Array.isArray(rawReport.assessedNotOnResumeMatches) ? rawReport.assessedNotOnResumeMatches : [],
    relevantProjects: Array.isArray(rawReport.relevantProjects) ? rawReport.relevantProjects : [],
    relevantExperience: Array.isArray(rawReport.relevantExperience) ? rawReport.relevantExperience : [],
    keywordCoverage:
      rawReport.keywordCoverage && typeof rawReport.keywordCoverage === 'object'
        ? {
            matchedCount: Math.max(0, Math.floor(Number(rawReport.keywordCoverage.matchedCount) || 0)),
            totalCount: Math.max(0, Math.floor(Number(rawReport.keywordCoverage.totalCount) || 0)),
            percent:
              rawReport.keywordCoverage.percent === null || rawReport.keywordCoverage.percent === undefined
                ? null
                : safeNum(rawReport.keywordCoverage.percent, 0),
          }
        : { matchedCount: 0, totalCount: 0, percent: null },
    missingInformation: Array.isArray(rawReport.missingInformation) ? rawReport.missingInformation : [],
    formattingIssues: Array.isArray(rawReport.formattingIssues) ? rawReport.formattingIssues : [],
    sectionIssues: Array.isArray(rawReport.sectionIssues) ? rawReport.sectionIssues : [],
    suggestions: Array.isArray(rawReport.suggestions) ? rawReport.suggestions : [],
    criteriaBreakdown: Array.isArray(rawReport.criteriaBreakdown) ? rawReport.criteriaBreakdown : [],
    readabilityMetrics:
      rawReport.readabilityMetrics && typeof rawReport.readabilityMetrics === 'object' ? rawReport.readabilityMetrics : {},
    breakdown: rawReport.breakdown && typeof rawReport.breakdown === 'object' ? rawReport.breakdown : {},
    disclaimer: typeof rawReport.disclaimer === 'string' ? rawReport.disclaimer : '',
  };

  const parsed = canonicalAtsReportSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new AppError({
      statusCode: 502,
      code: 'ATS_INVALID_REPORT',
      message: 'ATS report failed schema validation.',
      expose: true,
    });
  }
  return parsed.data;
}

export default {
  canonicalAtsReportSchema,
  buildCanonicalAtsReport,
  computeAtsGrade,
};
