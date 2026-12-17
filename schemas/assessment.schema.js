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
    .max(1000, 'Career objective cannot exceed 1000 characters')
    .optional()
    .default(''),
  primaryTargetRole: z
    .string()
    .trim()
    .max(120, 'Target job role cannot exceed 120 characters')
    .optional()
    .default(''),
  targetRoles: z
    .array(z.string().trim().min(1).max(120))
    .max(12)
    .optional()
    .default([]),
  careerInterests: z
    .array(z.string().trim().min(1).max(100))
    .max(20)
    .optional()
    .default([]),
  educationLevel: z
    .enum(['', ...EDUCATION_LEVELS], {
      message: 'Please select a valid education level',
    })
    .optional()
    .default(''),
  experienceLevel: z
    .enum(['', ...EXPERIENCE_LEVELS], {
      message: 'Please select a valid experience level',
    })
    .optional()
    .default(''),
  yearsExperience: z.number().int().min(0).max(60).nullable().optional(),
  selectedSkillIds: z
    .array(z.string().uuid('Invalid skill ID selected'))
    .max(20, 'You can select up to 20 skills at once')
    .optional()
    .default([]),
  preferredDifficulty: z.enum(['', ...DIFFICULTY_MODES]).optional().default(''),
  syncToCareerProfile: z.boolean().optional().default(true),
  skip: z.boolean().optional().default(false),
});

export const addSkillsSchema = z.object({
  skillIds: z
    .array(z.string().uuid('Invalid skill ID'))
    .min(1, 'Select at least 1 skill')
    .max(20, 'Cannot add more than 20 skills at once'),
  targetDifficulty: z.enum(DIFFICULTY_MODES).optional(),
  syncToCareerProfile: z.boolean().optional().default(true),
});

export const startAssessmentSchema = z.object({
  difficultyMode: z.enum(DIFFICULTY_MODES).optional(),
  forceNew: z.boolean().optional().default(false),
  abandonActive: z.boolean().optional().default(false),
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

export const archiveSkillSchema = z.object({
  isArchived: z.boolean().default(true),
});

export const updateSkillDifficultySchema = z.object({
  targetDifficulty: z.enum(DIFFICULTY_MODES),
});

export const customSkillIdParamSchema = z.object({
  id: z.string().uuid('Invalid custom skill ID'),
});

export const customSkillSchema = z.object({
  name: z.string().trim().min(2, 'Skill name must be at least 2 characters').max(120),
  category: z.string().trim().min(1).max(80).optional().default('Custom Skill'),
  selfRating: z.enum(['beginner', 'intermediate', 'advanced']).optional().default('intermediate'),
  notes: z.string().trim().max(500).optional().default(''),
});

export const LEARNING_ACTIVITY_TYPES = [
  'topic_review',
  'practice_exercise',
  'project_suggestion',
  'interview_prep',
  'resource',
  'milestone',
];

export const activityKeyParamSchema = z.object({
  activityKey: z.string().trim().min(2).max(160).regex(/^[a-zA-Z0-9:_.-]+$/, 'Invalid activity key'),
});

export const upsertLearningActivitySchema = z.object({
  skillId: z.string().uuid().nullable().optional(),
  topicSlug: z.string().trim().max(80).optional().default(''),
  activityType: z.enum(LEARNING_ACTIVITY_TYPES).optional().default('topic_review'),
  title: z.string().trim().min(2).max(240).optional(),
  status: z.enum(['pending', 'in_progress', 'completed']).default('completed'),
  notes: z.string().trim().max(1000).optional().default(''),
});

export const updateCareerGoalsSchema = z.object({
  careerObjective: z.string().trim().max(800).optional(),
  primaryTargetRole: z.string().trim().max(140).optional(),
  targetRoles: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  careerInterests: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  experienceLevel: z.enum(['', 'student', 'entry', 'mid', 'senior', 'lead']).optional(),
  educationLevel: z.enum(['', 'high_school', 'associate', 'bachelor', 'master', 'doctorate', 'bootcamp', 'other']).optional(),
  preferredDifficulty: z.enum(['', ...DIFFICULTY_MODES]).optional(),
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
      return 'beginner';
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
