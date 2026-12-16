import AppError from '../shared/errors/AppError.js';

/**
 * Evaluates whether an authenticated user has satisfied the Core Requirement:
 * "Every new user must complete the required skill assessment before creating their first resume."
 *
 * Legacy / existing production users who already created 1+ resumes (or already have
 * `firstResumeUnlockedAt` recorded) remain unlocked cleanly.
 */
export function evaluateFirstResumeGate({
  careerProfile = null,
  requirements = [],
  existingResumesCount = 0,
  skillsById = new Map(),
} = {}) {
  const safeResumesCount = Number(existingResumesCount) || 0;
  const onboardingCompleted = Boolean(careerProfile?.onboardingCompletedAt);
  const firstResumeUnlockedAt = careerProfile?.firstResumeUnlockedAt || null;

  const requiredReqs = (requirements || []).filter((r) => r.isRequired !== false);
  const requiredCompleted = requiredReqs.filter((r) => r.status === 'completed');
  const requiredPending = requiredReqs.filter((r) => r.status === 'pending' || r.status === 'in_progress');
  const requiredFailed = requiredReqs.filter((r) => r.status === 'failed');

  const formatSkillSummary = (req) => {
    const skill = skillsById.get(req.skillId);
    return {
      skillId: req.skillId,
      skillName: skill?.name || 'Skill',
      skillSlug: skill?.slug || '',
      status: req.status,
      latestScorePercent: req.latestScorePercent ?? null,
    };
  };

  // Existing production users with saved resumes or already-earned gate unlock stay unlocked
  if (safeResumesCount > 0) {
    return {
      unlocked: true,
      reason: 'EXISTING_RESUME_OWNER',
      message: 'Resume creation unlocked.',
      existingResumesCount: safeResumesCount,
      onboardingCompleted,
      firstResumeUnlockedAt,
      requiredTotal: requiredReqs.length,
      requiredCompleted: requiredCompleted.length,
      requiredPending: requiredPending.length,
      requiredFailed: requiredFailed.length,
      pendingSkills: requiredPending.map(formatSkillSummary),
      failedSkills: requiredFailed.map(formatSkillSummary),
    };
  }

  if (firstResumeUnlockedAt) {
    return {
      unlocked: true,
      reason: 'ASSESSMENT_GATE_CLEARED',
      message: 'Required skill assessment completed. You can create your first resume.',
      existingResumesCount: safeResumesCount,
      onboardingCompleted,
      firstResumeUnlockedAt,
      requiredTotal: requiredReqs.length,
      requiredCompleted: requiredCompleted.length,
      requiredPending: requiredPending.length,
      requiredFailed: requiredFailed.length,
      pendingSkills: requiredPending.map(formatSkillSummary),
      failedSkills: requiredFailed.map(formatSkillSummary),
    };
  }

  // New user with 0 resumes: must complete onboarding AND pass all required onboarding assessments
  if (!onboardingCompleted) {
    return {
      unlocked: false,
      reason: 'ONBOARDING_REQUIRED',
      message: 'Complete career onboarding and your required skill assessment before creating your first resume.',
      existingResumesCount: 0,
      onboardingCompleted: false,
      firstResumeUnlockedAt: null,
      requiredTotal: requiredReqs.length,
      requiredCompleted: requiredCompleted.length,
      requiredPending: requiredPending.length,
      requiredFailed: requiredFailed.length,
      pendingSkills: requiredPending.map(formatSkillSummary),
      failedSkills: requiredFailed.map(formatSkillSummary),
    };
  }

  if (requiredReqs.length === 0) {
    return {
      unlocked: false,
      reason: 'SKILL_SELECTION_REQUIRED',
      message: 'Select at least one skill during onboarding and complete its assessment before creating your first resume.',
      existingResumesCount: 0,
      onboardingCompleted: true,
      firstResumeUnlockedAt: null,
      requiredTotal: 0,
      requiredCompleted: 0,
      requiredPending: 0,
      requiredFailed: 0,
      pendingSkills: [],
      failedSkills: [],
    };
  }

  if (requiredPending.length > 0 || requiredFailed.length > 0 || requiredCompleted.length < requiredReqs.length) {
    const remainingCount = requiredPending.length + requiredFailed.length;
    return {
      unlocked: false,
      reason: requiredFailed.length > 0 && requiredPending.length === 0 ? 'ASSESSMENT_RETAKE_REQUIRED' : 'ASSESSMENT_PENDING',
      message:
        requiredFailed.length > 0 && requiredPending.length === 0
          ? `Retake and pass ${requiredFailed.length} skill assessment${requiredFailed.length === 1 ? '' : 's'} to unlock resume creation.`
          : `Complete ${remainingCount} remaining required skill assessment${remainingCount === 1 ? '' : 's'} to unlock your first resume.`,
      existingResumesCount: 0,
      onboardingCompleted: true,
      firstResumeUnlockedAt: null,
      requiredTotal: requiredReqs.length,
      requiredCompleted: requiredCompleted.length,
      requiredPending: requiredPending.length,
      requiredFailed: requiredFailed.length,
      pendingSkills: requiredPending.map(formatSkillSummary),
      failedSkills: requiredFailed.map(formatSkillSummary),
    };
  }

  return {
    unlocked: true,
    reason: 'ASSESSMENT_GATE_CLEARED',
    message: 'All required skill assessments completed! Resume creation is unlocked.',
    existingResumesCount: 0,
    onboardingCompleted: true,
    firstResumeUnlockedAt: null,
    requiredTotal: requiredReqs.length,
    requiredCompleted: requiredCompleted.length,
    requiredPending: 0,
    requiredFailed: 0,
    pendingSkills: [],
    failedSkills: [],
  };
}

export function assertCanCreateResume(gateStatus) {
  if (!gateStatus || gateStatus.unlocked) return;
  throw new AppError({
    statusCode: 403,
    code: 'SKILL_ASSESSMENT_REQUIRED',
    message:
      gateStatus.message ||
      'Complete career onboarding and your required skill assessment before creating your first resume.',
    expose: true,
    details: {
      redirectTo: gateStatus.onboardingCompleted ? '/skills' : '/skills/onboarding',
      gate: gateStatus,
    },
  });
}
