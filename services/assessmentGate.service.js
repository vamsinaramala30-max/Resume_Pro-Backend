import AppError from '../shared/errors/AppError.js';

/**
 * Evaluates an authenticated user's career discovery & assessment readiness status.
 *
 * Stage 1 Upgrade:
 * - Career discovery & assessments are OPTIONAL career-readiness recommendations.
 * - Resume creation is ALWAYS unlocked immediately after registration (`unlocked: true`).
 * - Existing user records, assessment progress, and historical unlocks are preserved.
 */
export function evaluateFirstResumeGate({
  careerProfile = null,
  requirements = [],
  existingResumesCount = 0,
  skillsById = new Map(),
} = {}) {
  const safeResumesCount = Number(existingResumesCount) || 0;
  const onboardingCompleted = Boolean(careerProfile?.onboardingCompletedAt);
  const onboardingSkipped = Boolean(careerProfile?.onboardingSkippedAt || careerProfile?.discoveryStatus === 'skipped');
  const firstResumeUnlockedAt = careerProfile?.firstResumeUnlockedAt || null;
  const discoveryStatus = onboardingCompleted
    ? 'completed'
    : onboardingSkipped
      ? 'skipped'
      : 'not_started';

  const activeReqs = (requirements || []).filter((r) => !r.isArchived);
  const requiredReqs = activeReqs.filter((r) => r.isRequired !== false);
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

  let reason = 'OPTIONAL_RECOMMENDATION';
  let message =
    'Resume Builder is ready to use immediately. Optional career discovery and skill assessments help identify gaps and personalize your roadmap.';

  if (safeResumesCount > 0 && requiredCompleted.length === 0 && !onboardingCompleted) {
    reason = 'EXISTING_RESUME_OWNER';
    message = 'Resume creation unlocked. Complete optional skill assessments anytime to validate your strengths.';
  } else if (
    firstResumeUnlockedAt ||
    (onboardingCompleted && requiredReqs.length > 0 && requiredPending.length === 0 && requiredFailed.length === 0)
  ) {
    reason = 'ASSESSMENT_GATE_CLEARED';
    message = 'All selected skill assessments completed! Your skill evidence and roadmap are active.';
  } else if (onboardingSkipped && !onboardingCompleted) {
    reason = 'ONBOARDING_SKIPPED';
    message =
      'Career discovery skipped for now. You can return anytime to assess skills and unlock personalized roadmaps.';
  } else if (onboardingCompleted && (requiredPending.length > 0 || requiredFailed.length > 0)) {
    const remainingCount = requiredPending.length + requiredFailed.length;
    reason = requiredFailed.length > 0 && requiredPending.length === 0 ? 'ASSESSMENT_RETAKE_RECOMMENDED' : 'ASSESSMENT_RECOMMENDED';
    message =
      requiredFailed.length > 0 && requiredPending.length === 0
        ? `Optional recommendation: retake ${requiredFailed.length} skill assessment${requiredFailed.length === 1 ? '' : 's'} to strengthen your verified profile.`
        : `Optional recommendation: complete ${remainingCount} pending skill assessment${remainingCount === 1 ? '' : 's'} to generate personalized learning feedback.`;
  }

  const assessmentsComplete = Boolean(
    onboardingCompleted && requiredReqs.length > 0 && requiredPending.length === 0 && requiredFailed.length === 0
  );

  return {
    unlocked: true,
    optionalRecommendation: true,
    assessmentsComplete,
    discoveryStatus,
    reason,
    message,
    existingResumesCount: safeResumesCount,
    onboardingCompleted,
    onboardingSkipped,
    firstResumeUnlockedAt,
    requiredTotal: requiredReqs.length,
    requiredCompleted: requiredCompleted.length,
    requiredPending: requiredPending.length,
    requiredFailed: requiredFailed.length,
    pendingSkills: requiredPending.map(formatSkillSummary),
    failedSkills: requiredFailed.map(formatSkillSummary),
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
