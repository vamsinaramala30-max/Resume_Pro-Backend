import { z } from 'zod';

export const EDUCATION_LEVELS = [
  'high_school',
  'associate',
  'bachelor',
  'master',
  'doctorate',
  'bootcamp',
  'self_taught',
  'other',
];

export const EXPERIENCE_LEVELS = ['student', 'entry', 'mid', 'senior', 'lead'];

export const DIFFICULTY_MODES = ['beginner', 'intermediate', 'advanced', 'comprehensive'];
export const QUESTION_DIFFICULTIES = ['beginner', 'intermediate', 'advanced'];
export const QUESTION_TYPES = ['mcq', 'multi_select', 'conceptual', 'coding', 'debugging', 'scenario'];
export const PROFICIENCY_LEVELS = ['Foundation', 'Developing', 'Proficient', 'Advanced'];
export const SKILL_KINDS = ['technical', 'non_technical'];

export const uuidParamSchema = z.object({
  id: z.string().uuid('Invalid identifier'),
});

export const skillIdParamSchema = z.object({
  skillId: z.string().uuid('Invalid skill ID'),
});

export const attemptIdParamSchema = z.object({
  attemptId: z.string().uuid('Invalid attempt ID'),
});

export const onboardingSchema = z.object({
  careerObjective: z
    .string()
    .trim()
    .min(15, 'Career objective must be at least 15 characters')
    .max(1000, 'Career objective cannot exceed 1000 characters'),
  primaryTargetRole: z
    .string()
    .trim()
    .min(2, 'Target job role is required')
    .max(120, 'Target job role cannot exceed 120 characters'),
  professionalField: z
    .string()
    .trim()
    .max(120)
    .optional()
    .default(''),
  targetRoles: z
    .array(z.string().trim().min(1).max(120))
    .max(12)
    .optional()
    .default([]),
  educationLevel: z.enum(EDUCATION_LEVELS, {
    message: 'Please select a valid education level',
  }),
  experienceLevel: z.enum(EXPERIENCE_LEVELS, {
    message: 'Please select a valid experience level',
  }),
  yearsExperience: z.number().int().min(0).max(60).nullable().optional(),
  selectedSkillIds: z
    .array(z.string().uuid('Invalid skill ID selected'))
    .min(1, 'Select at least 1 skill to assess')
    .max(25, 'You can select up to 25 skills at once'),
  preferredDifficulty: z.enum(DIFFICULTY_MODES).optional().default('comprehensive'),
  syncToCareerProfile: z.boolean().optional().default(true),
});

export const addSkillsSchema = z.object({
  skillIds: z
    .array(z.string().uuid('Invalid skill ID'))
    .min(1, 'Select at least 1 skill')
    .max(25, 'Cannot add more than 25 skills at once'),
  targetDifficulty: z.enum(DIFFICULTY_MODES).optional().default('comprehensive'),
  syncToCareerProfile: z.boolean().optional().default(true),
});

export const startAssessmentSchema = z.object({
  difficultyMode: z.enum(DIFFICULTY_MODES).optional(),
  forceNew: z.boolean().optional().default(false),
});

export const answerPayloadSchema = z
  .object({
    selectedOptionId: z.string().trim().max(40).optional(),
    selectedOptionIds: z.array(z.string().trim().max(40)).max(20).optional(),
    text: z.string().max(8000).optional(),
    code: z.string().max(15000).optional(),
  })
  .strict();

export const singleAnswerItemSchema = z.object({
  questionId: z.string().uuid('Invalid question ID'),
  answerPayload: answerPayloadSchema.default({}),
  isFlagged: z.boolean().optional().default(false),
  timeSpentSeconds: z.number().int().min(0).max(86400).optional().default(0),
});

export const saveAnswersSchema = z.object({
  currentQuestionIndex: z.number().int().min(0).max(100).optional(),
  answers: z.array(singleAnswerItemSchema).max(50).default([]),
});

// Explicitly strip unknown keys (score, passed, userId, etc.) to prevent client score tampering
export const submitAssessmentSchema = z
  .object({
    currentQuestionIndex: z.number().int().min(0).max(100).optional(),
    answers: z.array(singleAnswerItemSchema).max(50).optional().default([]),
  })
  .strip();

export const adminSkillCreateSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/, 'Slug must be lowercase alphanumeric/hyphen'),
  name: z.string().trim().min(1).max(100),
  categoryId: z.string().uuid('Valid categoryId is required'),
  skillKind: z.enum(SKILL_KINDS).default('technical'),
  description: z.string().trim().max(600).default(''),
  topics: z
    .array(
      z.object({
        slug: z.string().trim().regex(/^[a-z0-9-]{2,64}$/),
        name: z.string().trim().min(1).max(100),
        description: z.string().trim().max(400).default(''),
      })
    )
    .min(1)
    .max(20),
  supportedQuestionTypes: z.array(z.enum(QUESTION_TYPES)).min(1).default(['mcq', 'multi_select', 'conceptual', 'scenario']),
  defaultTimeLimitSeconds: z.number().int().min(0).max(7200).default(900),
  defaultQuestionCount: z.number().int().min(1).max(40).default(8),
  passingScorePercent: z.number().int().min(1).max(100).default(50),
  retakeCooldownMinutes: z.number().int().min(0).max(10080).default(0),
});

export const adminQuestionCreateSchema = z.object({
  skillId: z.string().uuid('Valid skillId is required'),
  topicSlug: z.string().trim().min(1).max(64),
  difficulty: z.enum(QUESTION_DIFFICULTIES),
  questionType: z.enum(QUESTION_TYPES),
  prompt: z.string().trim().min(10).max(4000),
  codeSnippet: z.string().max(10000).default(''),
  language: z.string().trim().max(40).default(''),
  options: z
    .array(z.object({ id: z.string().trim().min(1).max(20), text: z.string().trim().min(1).max(1000) }))
    .max(10)
    .default([]),
  answerKey: z.record(z.string(), z.unknown()),
  evaluationConfig: z.record(z.string(), z.unknown()).default({}),
  explanation: z.string().trim().max(3000).default(''),
  scoringWeight: z.number().positive().max(20).default(1),
  reviewStatus: z.enum(['draft', 'reviewed', 'retired']).default('reviewed'),
  isActive: z.boolean().default(true),
});

export function recommendDifficultyForExperience(experienceLevel = '') {
  switch (experienceLevel) {
    case 'student':
    case 'entry':
      return 'beginner';
    case 'mid':
      return 'intermediate';
    case 'senior':
    case 'lead':
      return 'advanced';
    default:
      return 'comprehensive';
  }
}

export function defaultYearsForExperienceLevel(experienceLevel = '') {
  switch (experienceLevel) {
    case 'student':
      return 0;
    case 'entry':
      return 1;
    case 'mid':
      return 3;
    case 'senior':
      return 6;
    case 'lead':
      return 9;
    default:
      return null;
  }
}
