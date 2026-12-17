import { SKILL_LEARNING_RESOURCES } from '../data/assessmentCatalog/learningResources.js';
import { recommendDifficultyForExperience } from '../schemas/assessment.schema.js';
import { computeDifficultyProgressForSkill, recommendNextDifficultyLevel } from './assessment.service.js';

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Compares chronological attempts/results per skill and difficulty mode cleanly
 * without fabricating improvements or rewriting historical outcomes.
 */
export function buildAttemptComparisons({
  attempts = [],
  results = [],
  skillsById = new Map(),
} = {}) {
  const resultByAttemptId = new Map((results || []).map((r) => [r.attemptId, r]));
  const groupedBySkill = new Map();

  for (const att of attempts || []) {
    if (att.status !== 'submitted') continue;
    const res = resultByAttemptId.get(att.id);
    if (!res) continue;
    if (!groupedBySkill.has(att.skillId)) groupedBySkill.set(att.skillId, []);
    groupedBySkill.get(att.skillId).push({ attempt: att, result: res });
  }

  const comparisons = [];
  for (const [skillId, entries] of groupedBySkill.entries()) {
    const skill = skillsById.get(skillId);
    const chronological = [...entries].sort(
      (a, b) =>
        new Date(a.attempt.submittedAt || a.result.createdAt) -
        new Date(b.attempt.submittedAt || b.result.createdAt)
    );
    if (chronological.length === 0) continue;

    const latest = chronological[chronological.length - 1];
    const previous = chronological.length >= 2 ? chronological[chronological.length - 2] : null;
    const scoreDelta = previous
      ? round2(Number(latest.result.scorePercent) - Number(previous.result.scorePercent))
      : null;

    const topicDeltas = [];
    if (previous) {
      const prevTopicMap = new Map(
        (previous.result.topicBreakdown || []).map((t) => [t.topicSlug, Number(t.scorePercent || 0)])
      );
      for (const curT of latest.result.topicBreakdown || []) {
        const prevPct = prevTopicMap.get(curT.topicSlug);
        if (prevPct !== undefined) {
          topicDeltas.push({
            topicSlug: curT.topicSlug,
            topicName: curT.topicName,
            previousScorePercent: prevPct,
            latestScorePercent: Number(curT.scorePercent || 0),
            deltaPercent: round2(Number(curT.scorePercent || 0) - prevPct),
          });
        }
      }
    }

    comparisons.push({
      skillId,
      skillName: skill?.name || 'Skill',
      skillSlug: skill?.slug || '',
      totalSubmittedAttempts: chronological.length,
      latest: {
        attemptId: latest.attempt.id,
        attemptNumber: latest.attempt.attemptNumber,
        difficultyMode: latest.attempt.difficultyMode,
        scorePercent: Number(latest.result.scorePercent),
        proficiencyLevel: latest.result.proficiencyLevel,
        passed: Boolean(latest.result.passed),
        submittedAt: latest.attempt.submittedAt || latest.result.createdAt,
      },
      previous: previous
        ? {
            attemptId: previous.attempt.id,
            attemptNumber: previous.attempt.attemptNumber,
            difficultyMode: previous.attempt.difficultyMode,
            scorePercent: Number(previous.result.scorePercent),
            proficiencyLevel: previous.result.proficiencyLevel,
            passed: Boolean(previous.result.passed),
            submittedAt: previous.attempt.submittedAt || previous.result.createdAt,
          }
        : null,
      scoreDelta,
      trend:
        scoreDelta === null
          ? 'baseline'
          : scoreDelta > 0
            ? 'improved'
            : scoreDelta < 0
              ? 'declined'
              : 'steady',
      topicDeltas,
    });
  }

  return comparisons.sort(
    (a, b) => new Date(b.latest.submittedAt) - new Date(a.latest.submittedAt)
  );
}

/**
 * Generates a deterministic 10-section personalized learning roadmap using strictly
 * verified assessment scores, topic accuracy, difficulty progression, career goals,
 * skill evidence, and persisted user activity progress. Never fabricates skills.
 */
export function generateDeterministicLearningRoadmap({
  careerProfile = {},
  requirements = [],
  attempts = [],
  results = [],
  difficultyProgressRows = [],
  skillsById = new Map(),
  customSkills = [],
  learningActivities = [],
} = {}) {
  const activityByKey = new Map(
    (learningActivities || []).map((a) => [a.activityKey, a])
  );

  const attachActivityState = (item) => {
    const saved = activityByKey.get(item.activityKey);
    return {
      ...item,
      status: saved?.status || 'pending',
      notes: saved?.notes || '',
      completedAt: saved?.completedAt || null,
    };
  };

  const activeReqs = (requirements || []).filter((r) => !r.isArchived);
  const targetRoles = [
    ...(Array.isArray(careerProfile?.targetRoles) ? careerProfile.targetRoles : []),
    careerProfile?.primaryTargetRole || '',
  ].filter(Boolean);
  const uniqueTargetRoles = Array.from(new Set(targetRoles));
  const goalContext = uniqueTargetRoles.length
    ? uniqueTargetRoles.join(', ')
    : careerProfile?.careerObjective || 'general career readiness';

  // Chronological results latest per skill
  const latestResultBySkill = new Map();
  for (const r of [...(results || [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))) {
    if (!latestResultBySkill.has(r.skillId)) {
      latestResultBySkill.set(r.skillId, r);
    }
  }

  const assessedReqs = activeReqs.filter(
    (r) => r.bestScorePercent !== null && r.bestScorePercent !== undefined
  );
  const averageBestScore =
    assessedReqs.length > 0
      ? round2(assessedReqs.reduce((acc, r) => acc + Number(r.bestScorePercent), 0) / assessedReqs.length)
      : null;

  const overallLabel =
    averageBestScore === null
      ? 'Not Yet Assessed'
      : averageBestScore >= 85
        ? 'Advanced'
        : averageBestScore >= 65
          ? 'Proficient'
          : averageBestScore >= 40
            ? 'Developing'
            : 'Foundation';

  // 1. Current Knowledge Level
  const currentKnowledgeLevel = {
    label: overallLabel,
    averageScorePercent: averageBestScore,
    assessedSkillsCount: assessedReqs.length,
    selectedSkillsCount: activeReqs.length,
    customSelfReportedCount: (customSkills || []).filter((c) => !c.isArchived).length,
    targetRoles: uniqueTargetRoles,
    experienceLevel: careerProfile?.experienceLevel || '',
    preferredDifficulty:
      careerProfile?.preferredDifficulty ||
      recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
    rationale:
      assessedReqs.length > 0
        ? `Derived strictly from ${assessedReqs.length} assessed skill(s) averaging ${averageBestScore}% across ${results.length} submitted attempt(s); ${Math.max(0, activeReqs.length - assessedReqs.length)} selected skill(s) remain unassessed.`
        : activeReqs.length > 0
          ? `You have ${activeReqs.length} selected skill(s) queued without submitted attempts yet. Complete an initial diagnostic assessment to establish verified strengths and gaps.`
          : 'No skills assessed or queued yet. Select target skills from the catalog (or General Readiness modules) to generate an assessment-backed plan.',
  };

  // Extract topic performance across assessed results + skill difficulty state
  const strongAreas = [];
  const weakAreas = [];
  const topicsRequiringImprovement = [];
  const seenWeakTopicKey = new Set();

  for (const res of latestResultBySkill.values()) {
    const skill = skillsById.get(res.skillId);
    if (!skill) continue;
    for (const tb of res.topicBreakdown || []) {
      const pct = Number(tb.scorePercent ?? 0);
      const entry = {
        skillId: skill.id,
        skillName: skill.name,
        skillSlug: skill.slug,
        topicSlug: tb.topicSlug,
        topicName: tb.topicName || tb.topicSlug,
        scorePercent: pct,
        earnedPoints: Number(tb.earnedPoints || 0),
        maxPoints: Number(tb.maxPoints || 0),
      };
      if (pct >= 70) {
        strongAreas.push({
          ...entry,
          rationale: `Achieved ${pct}% accuracy (${entry.earnedPoints}/${entry.maxPoints} pts) in your latest ${skill.name} assessment.`,
        });
      } else {
        weakAreas.push({
          ...entry,
          rationale: `Scored ${pct}% (${entry.earnedPoints}/${entry.maxPoints} pts) on ${entry.topicName} in ${skill.name}, below the 70% mastery benchmark.`,
        });
        seenWeakTopicKey.add(`${skill.id}:${tb.topicSlug}`);
        topicsRequiringImprovement.push({
          ...entry,
          priority: pct < 50 ? 'high' : 'medium',
          rationale: `Needs focused remediation: ${entry.topicName} scored ${pct}% in ${skill.name}.`,
          revisitAction: {
            skillId: skill.id,
            recommendedDifficulty:
              pct < 45 ? 'beginner' : recommendNextDifficultyLevel(computeDifficultyProgressForSkill({ skillId: skill.id, attempts, results, storedProgressRows: difficultyProgressRows })),
            path: `/skills/assess/${skill.id}`,
          },
        });
      }
    }
  }

  strongAreas.sort((a, b) => b.scorePercent - a.scorePercent);
  weakAreas.sort((a, b) => a.scorePercent - b.scorePercent);
  topicsRequiringImprovement.sort((a, b) => (a.scorePercent ?? 101) - (b.scorePercent ?? 101));

  // Add unattempted selected skills' foundational topics cleanly to topicsRequiringImprovement
  for (const req of activeReqs) {
    const skill = skillsById.get(req.skillId);
    if (!skill) continue;
    if (req.attemptsCount === 0) {
      const firstTopic = (skill.topics || [])[0];
      if (firstTopic && !seenWeakTopicKey.has(`${skill.id}:${firstTopic.slug}`)) {
        topicsRequiringImprovement.push({
          skillId: skill.id,
          skillName: skill.name,
          skillSlug: skill.slug,
          topicSlug: firstTopic.slug,
          topicName: firstTopic.name,
          scorePercent: null,
          priority: 'medium',
          rationale: `Selected for your target role (${goalContext}) cleanly, with no diagnostic baseline recorded yet.`,
          revisitAction: {
            skillId: skill.id,
            recommendedDifficulty:
              req.targetDifficulty ||
              careerProfile?.preferredDifficulty ||
              recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
            path: `/skills/assess/${skill.id}`,
          },
        });
      }
    }
  }

  // Skills prioritized in roadmap: weak/failed first, then pending selected, then passing intermediate/beginner ready to advance
  const prioritizedReqs = [...activeReqs].sort((a, b) => {
    const rank = (r) => (r.status === 'failed' ? 0 : r.status === 'pending' ? 1 : 2);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return Number(a.latestScorePercent ?? 50) - Number(b.latestScorePercent ?? 50);
  });

  // Fallback focus skills if user has not selected any skills yet: match goal context or recommend foundational skills
  const focusSkills =
    prioritizedReqs.length > 0
      ? prioritizedReqs.map((r) => ({ req: r, skill: skillsById.get(r.skillId) })).filter((x) => Boolean(x.skill))
      : Array.from(skillsById.values())
          .slice(0, 3)
          .map((skill) => ({ req: null, skill }));

  // 5. Recommended Learning Sequence
  const recommendedLearningSequence = [];
  for (const item of topicsRequiringImprovement.slice(0, 6)) {
    const prefix = item.scorePercent !== null ? `Score ${item.scorePercent}%` : 'Baseline unassessed';
    recommendedLearningSequence.push(
      attachActivityState({
        activityKey: `seq:${item.skillSlug}:${item.topicSlug}`,
        phase: item.scorePercent !== null && item.scorePercent < 50 ? '1. Immediate Remediation' : '2. Core Reinforcement',
        skillId: item.skillId,
        skillName: item.skillName,
        topicSlug: item.topicSlug,
        topicName: item.topicName,
        activityType: 'topic_review',
        title: `Review ${item.topicName} (${item.skillName})`,
        rationale: `${prefix} on ${item.topicName} — directly supports your goal (${goalContext}).`,
      })
    );
  }

  // 6. Practical Exercises
  const practicalExercises = [];
  const seenExKeys = new Set();
  for (const { req, skill } of focusSkills.slice(0, 5)) {
    const guide = SKILL_LEARNING_RESOURCES[skill.slug];
    if (!guide?.exercises?.length) continue;
    const weakTopicsForSkill = new Set(
      weakAreas.filter((w) => w.skillId === skill.id).map((w) => w.topicSlug)
    );
    const matching = guide.exercises.filter(
      (ex) => weakTopicsForSkill.size === 0 || weakTopicsForSkill.has(ex.topicSlug)
    );
    for (const [idx, ex] of (matching.length ? matching : guide.exercises.slice(0, 1)).entries()) {
      const activityKey = `ex:${skill.slug}:${ex.topicSlug}:${idx + 1}`;
      if (seenExKeys.has(activityKey)) continue;
      seenExKeys.add(activityKey);
      practicalExercises.push(
        attachActivityState({
          activityKey,
          skillId: skill.id,
          skillName: skill.name,
          topicSlug: ex.topicSlug,
          activityType: 'practice_exercise',
          title: ex.title,
          rationale: weakTopicsForSkill.has(ex.topicSlug)
            ? `Targeted practice for weak topic "${ex.topicSlug}" identified in ${skill.name}.`
            : req
              ? `Hands-on exercise for selected skill ${skill.name}.`
              : `Starter exercise aligned to ${goalContext}.`,
        })
      );
    }
  }

  // 7. Project Suggestions (Explicitly labeled as ideas to build, NEVER existing experience)
  const projectSuggestions = [];
  for (const { req, skill } of focusSkills.slice(0, 4)) {
    const guide = SKILL_LEARNING_RESOURCES[skill.slug];
    if (!guide?.projects?.length) continue;
    guide.projects.slice(0, 2).forEach((projTitle, idx) => {
      projectSuggestions.push(
        attachActivityState({
          activityKey: `proj:${skill.slug}:${idx + 1}`,
          skillId: skill.id,
          skillName: skill.name,
          topicSlug: skill.topics?.[0]?.slug || '',
          activityType: 'project_suggestion',
          title: projTitle,
          isSuggestedProject: true,
          evidenceDisclaimer: 'Portfolio project idea to build & verify — add to your resume only after completing it yourself.',
          rationale: req?.bestScorePercent !== null && req?.bestScorePercent !== undefined
            ? `Reinforces practical portfolio proof for ${skill.name} (current best: ${req.bestScorePercent}%).`
            : `Builds demonstrable proof of ${skill.name} for your target role (${goalContext}).`,
        })
      );
    });
  }

  // 8. Interview Preparation Tasks
  const interviewPreparationTasks = [];
  for (const { req, skill } of focusSkills.slice(0, 5)) {
    const guide = SKILL_LEARNING_RESOURCES[skill.slug];
    if (!guide?.interviewTasks?.length) continue;
    guide.interviewTasks.slice(0, 2).forEach((taskTitle, idx) => {
      interviewPreparationTasks.push(
        attachActivityState({
          activityKey: `int:${skill.slug}:${idx + 1}`,
          skillId: skill.id,
          skillName: skill.name,
          topicSlug: skill.topics?.[0]?.slug || '',
          activityType: 'interview_prep',
          title: taskTitle,
          rationale: req?.status === 'failed'
            ? `Prioritized because your previous ${skill.name} attempt highlighted conceptual gaps to drill before interviews.`
            : `Prepares clear technical explanations expected for ${goalContext}.`,
        })
      );
    });
  }

  // 9. Recommended Free Learning Resources
  const recommendedFreeResources = [];
  const seenUrl = new Set();
  for (const { skill } of focusSkills.slice(0, 6)) {
    const guide = SKILL_LEARNING_RESOURCES[skill.slug];
    if (!guide?.resources?.length) continue;
    guide.resources.slice(0, 2).forEach((resItem, idx) => {
      if (seenUrl.has(resItem.url)) return;
      seenUrl.add(resItem.url);
      recommendedFreeResources.push(
        attachActivityState({
          activityKey: `res:${skill.slug}:${idx + 1}`,
          skillId: skill.id,
          skillName: skill.name,
          topicSlug: skill.topics?.[0]?.slug || '',
          activityType: 'resource',
          title: resItem.title,
          url: resItem.url,
          provider: resItem.provider,
          free: true,
          rationale: `Verified free official documentation covering ${skill.name}.`,
        })
      );
    });
  }

  // 10. Suggested Reassessment Milestones
  const suggestedReassessmentMilestones = [];
  for (const { req, skill } of focusSkills) {
    if (!req) {
      suggestedReassessmentMilestones.push(
        attachActivityState({
          activityKey: `mile:${skill.slug}:beginner`,
          skillId: skill.id,
          skillName: skill.name,
          topicSlug: skill.topics?.[0]?.slug || '',
          activityType: 'milestone',
          title: `Take ${skill.name} (${recommendDifficultyForExperience(careerProfile?.experienceLevel || '')}) Diagnostic`,
          targetDifficulty: recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
          passingTargetPercent: skill.passingScorePercent || 50,
          actionPath: `/skills/assess/${skill.id}`,
          rationale: 'Establish a verified initial baseline without risking fake or estimated scores.',
        })
      );
      continue;
    }

    const dp = computeDifficultyProgressForSkill({
      skillId: skill.id,
      attempts,
      results,
      storedProgressRows: difficultyProgressRows,
    });
    const nextDiff = recommendNextDifficultyLevel(dp);
    const curMode = dp[nextDiff];
    const cooldownActive = Boolean(
      req.nextRetakeEligibleAt && new Date(req.nextRetakeEligibleAt).getTime() > Date.now()
    );

    suggestedReassessmentMilestones.push(
      attachActivityState({
        activityKey: `mile:${skill.slug}:${nextDiff}`,
        skillId: skill.id,
        skillName: skill.name,
        topicSlug: weakAreas.find((w) => w.skillId === skill.id)?.topicSlug || skill.topics?.[0]?.slug || '',
        activityType: 'milestone',
        title:
          req.attemptsCount === 0
            ? `Complete initial ${skill.name} (${req.targetDifficulty}) assessment`
            : curMode?.attemptsCount > 0 && !curMode?.passed
              ? `Retake ${skill.name} (${nextDiff}) and aim for >= ${skill.passingScorePercent || 50}% (current latest: ${curMode.latestScorePercent}%)`
              : `Attempt ${skill.name} (${nextDiff}) milestone to advance mastery`,
        targetDifficulty: req.attemptsCount === 0 ? req.targetDifficulty : nextDiff,
        passingTargetPercent: skill.passingScorePercent || 50,
        nextRetakeEligibleAt: cooldownActive ? req.nextRetakeEligibleAt : null,
        actionPath: `/skills/assess/${skill.id}`,
        rationale:
          req.attemptsCount === 0
            ? `Skill is queued at ${req.targetDifficulty} difficulty and has not been attempted yet.`
            : dp.beginner?.passed && !dp.intermediate?.passed
              ? 'Beginner tier passed! Intermediate validates independent application at higher depth.'
              : dp.intermediate?.passed && !dp.advanced?.passed
                ? 'Intermediate passed! Advanced validates production troubleshooting and architecture tradeoffs.'
                : 'Reassess periodically to confirm retention on previously weaker topics.',
      })
    );
  }

  const allTrackable = [
    ...recommendedLearningSequence,
    ...practicalExercises,
    ...projectSuggestions,
    ...interviewPreparationTasks,
    ...recommendedFreeResources,
    ...suggestedReassessmentMilestones,
  ];
  const completedCount = allTrackable.filter((i) => i.status === 'completed').length;
  const inProgressCount = allTrackable.filter((i) => i.status === 'in_progress').length;
  const pendingCount = Math.max(0, allTrackable.length - completedCount - inProgressCount);

  return {
    generatedAt: new Date().toISOString(),
    goals: {
      careerObjective: careerProfile?.careerObjective || '',
      primaryTargetRole: careerProfile?.primaryTargetRole || '',
      targetRoles: uniqueTargetRoles,
      careerInterests: Array.isArray(careerProfile?.careerInterests) ? careerProfile.careerInterests : [],
      experienceLevel: careerProfile?.experienceLevel || '',
      educationLevel: careerProfile?.educationLevel || '',
      preferredDifficulty:
        careerProfile?.preferredDifficulty ||
        recommendDifficultyForExperience(careerProfile?.experienceLevel || ''),
    },
    currentKnowledgeLevel,
    strongAreas: strongAreas.slice(0, 10),
    weakAreas: weakAreas.slice(0, 10),
    topicsRequiringImprovement,
    recommendedLearningSequence,
    practicalExercises,
    projectSuggestions,
    interviewPreparationTasks,
    recommendedFreeResources,
    suggestedReassessmentMilestones,
    progressSummary: {
      totalActivities: allTrackable.length,
      completedCount,
      inProgressCount,
      pendingCount,
      completionPercent: allTrackable.length > 0 ? Math.round((completedCount / allTrackable.length) * 100) : 0,
    },
  };
}
