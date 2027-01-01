import { v4 as uuidv4 } from 'uuid';
import supabaseAdmin from '../config/supabase.js';
import AppError from '../shared/errors/AppError.js';
import {
  DEFAULT_PROFICIENCY_THRESHOLDS,
  PROFESSIONAL_DOMAINS,
  PROFESSIONAL_ROLES,
  ROLE_SKILL_MAPPINGS,
} from '../data/assessmentCatalog/categories.js';

function assertDb(client = supabaseAdmin) {
  if (!client) {
    throw new Error('Database is not configured. Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }
}

export function isMissingAssessmentSchemaError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    (msg.includes('relation') && msg.includes('does not exist'))
  );
}

export function wrapAssessmentDbError(err) {
  if (err instanceof AppError) return err;
  if (isMissingAssessmentSchemaError(err)) {
    return new AppError({
      statusCode: 503,
      code: 'ASSESSMENT_MIGRATION_REQUIRED',
      message:
        'Skill Assessment Engine database tables are not migrated yet. Please run 010_skill_assessment_engine.sql and 011_seed_skill_catalog_and_questions.sql in Supabase.',
      expose: true,
    });
  }
  return err;
}

export const skillCategories = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      kind: row.kind,
      description: row.description || '',
      displayOrder: row.display_order || 0,
      isActive: Boolean(row.is_active),
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_categories')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findById(id, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_categories')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const professionalDomains = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      displayOrder: Number(row.display_order || 0),
      isActive: Boolean(row.is_active),
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('professional_domains')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) {
      if (isMissingAssessmentSchemaError(error)) {
        return PROFESSIONAL_DOMAINS.filter((d) => d.isActive !== false);
      }
      throw wrapAssessmentDbError(error);
    }
    return (data && data.length > 0)
      ? data.map(this.mapRow)
      : PROFESSIONAL_DOMAINS.filter((d) => d.isActive !== false);
  },
};

export const professionalRoles = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      domainId: row.domain_id,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      displayOrder: Number(row.display_order || 0),
      isActive: Boolean(row.is_active),
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('professional_roles')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) {
      if (isMissingAssessmentSchemaError(error)) {
        return PROFESSIONAL_ROLES.filter((r) => r.isActive !== false);
      }
      throw wrapAssessmentDbError(error);
    }
    return (data && data.length > 0)
      ? data.map(this.mapRow)
      : PROFESSIONAL_ROLES.filter((r) => r.isActive !== false);
  },
};

export const roleSkillMappings = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      roleId: row.role_id,
      skillId: row.skill_id,
      skillKind: row.skill_kind || 'technical',
      priority: row.priority || 'recommended',
      recommendedDifficulty: row.recommended_difficulty || 'comprehensive',
      displayOrder: Number(row.display_order || 0),
      isActive: Boolean(row.is_active),
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('role_skill_mappings')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) {
      if (isMissingAssessmentSchemaError(error)) {
        return ROLE_SKILL_MAPPINGS.filter((m) => m.isActive !== false);
      }
      throw wrapAssessmentDbError(error);
    }
    return (data && data.length > 0)
      ? data.map(this.mapRow)
      : ROLE_SKILL_MAPPINGS.filter((m) => m.isActive !== false);
  },
};

export const skillCatalog = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      categoryId: row.category_id,
      domainSlug: row.domain_slug || 'software-development',
      skillKind: row.skill_kind || 'technical',
      description: row.description || '',
      topics: Array.isArray(row.topics) ? row.topics : [],
      supportedQuestionTypes: Array.isArray(row.supported_question_types)
        ? row.supported_question_types
        : ['mcq', 'multi_select', 'conceptual', 'scenario'],
      supportedDifficulties: Array.isArray(row.supported_difficulties)
        ? row.supported_difficulties
        : ['beginner', 'intermediate', 'advanced'],
      difficultyLevels: Array.isArray(row.difficulty_levels)
        ? row.difficulty_levels
        : Array.isArray(row.supported_difficulties)
          ? row.supported_difficulties
          : ['beginner', 'intermediate', 'advanced'],
      assessmentEligible: row.assessment_eligible !== undefined ? Boolean(row.assessment_eligible) : true,
      defaultTimeLimitSeconds: Number(row.default_time_limit_seconds ?? 900),
      defaultQuestionCount: Number(row.default_question_count ?? 8),
      passingScorePercent: Number(row.passing_score_percent ?? 50),
      proficiencyThresholds: row.proficiency_thresholds || { ...DEFAULT_PROFICIENCY_THRESHOLDS },
      retakeCooldownMinutes: Number(row.retake_cooldown_minutes ?? 0),
      assessmentVersion: Number(row.assessment_version ?? 1),
      isActive: Boolean(row.is_active),
      displayOrder: Number(row.display_order ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listActive(client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findById(id, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async findByIds(ids = [], client = supabaseAdmin) {
    if (!ids.length) return [];
    assertDb(client);
    const { data, error } = await client
      .from('skill_catalog')
      .select('*')
      .in('id', ids)
      .eq('is_active', true);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async upsertSkill(skillInput, client = supabaseAdmin) {
    assertDb(client);
    const skillId = skillInput.id || uuidv4();
    const topicsPayload = (skillInput.topics || []).map((t, idx) => ({
      id: t.id || uuidv4(),
      slug: t.slug,
      name: t.name,
      description: t.description || '',
      displayOrder: idx + 1,
    }));

    const { data, error } = await client
      .from('skill_catalog')
      .upsert(
        {
          id: skillId,
          slug: skillInput.slug,
          name: skillInput.name,
          category_id: skillInput.categoryId,
          skill_kind: skillInput.skillKind || 'technical',
          description: skillInput.description || '',
          topics: topicsPayload,
          supported_question_types: skillInput.supportedQuestionTypes,
          supported_difficulties: skillInput.supportedDifficulties || ['beginner', 'intermediate', 'advanced'],
          default_time_limit_seconds: skillInput.defaultTimeLimitSeconds ?? 900,
          default_question_count: skillInput.defaultQuestionCount ?? 8,
          passing_score_percent: skillInput.passingScorePercent ?? 50,
          proficiency_thresholds: skillInput.proficiencyThresholds || DEFAULT_PROFICIENCY_THRESHOLDS,
          retake_cooldown_minutes: skillInput.retakeCooldownMinutes ?? 0,
          assessment_version: skillInput.assessmentVersion ?? 1,
          is_active: skillInput.isActive !== false,
          display_order: skillInput.displayOrder ?? 99,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'slug' }
      )
      .select()
      .single();
    if (error) throw wrapAssessmentDbError(error);

    if (topicsPayload.length > 0) {
      const { error: topicErr } = await client.from('skill_topics').upsert(
        topicsPayload.map((t) => ({
          id: t.id,
          skill_id: data.id,
          slug: t.slug,
          name: t.name,
          description: t.description,
          display_order: t.displayOrder,
          is_active: true,
        })),
        { onConflict: 'skill_id,slug' }
      );
      if (topicErr) throw wrapAssessmentDbError(topicErr);
    }

    return this.mapRow(data);
  },
};

export const skillTopics = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      skillId: row.skill_id,
      slug: row.slug,
      name: row.name,
      description: row.description || '',
      displayOrder: Number(row.display_order || 0),
      isActive: Boolean(row.is_active),
    };
  },

  async listBySkill(skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('skill_topics')
      .select('*')
      .eq('skill_id', skillId)
      .eq('is_active', true)
      .order('display_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentQuestions = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      skillId: row.skill_id,
      topicId: row.topic_id || null,
      topicSlug: row.topic_slug,
      difficulty: row.difficulty,
      questionType: row.question_type,
      prompt: row.prompt,
      codeSnippet: row.code_snippet || '',
      language: row.language || '',
      options: Array.isArray(row.options) ? row.options : [],
      answerKey: row.answer_key || {},
      evaluationConfig: row.evaluation_config || {},
      explanation: row.explanation || '',
      scoringWeight: Number(row.scoring_weight ?? 1),
      questionVersion: Number(row.question_version ?? 1),
      reviewStatus: row.review_status || 'reviewed',
      isActive: Boolean(row.is_active),
    };
  },

  async listActiveReviewedBySkill(skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .select('*')
      .eq('skill_id', skillId)
      .eq('is_active', true)
      .eq('review_status', 'reviewed');
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findByIds(ids = [], client = supabaseAdmin) {
    if (!ids.length) return [];
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .select('*')
      .in('id', ids);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async createQuestion(q, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_questions')
      .insert([
        {
          id: q.id || uuidv4(),
          skill_id: q.skillId,
          topic_id: q.topicId || null,
          topic_slug: q.topicSlug,
          difficulty: q.difficulty,
          question_type: q.questionType,
          prompt: q.prompt,
          code_snippet: q.codeSnippet || '',
          language: q.language || '',
          options: q.options || [],
          answer_key: q.answerKey,
          evaluation_config: q.evaluationConfig || {},
          explanation: q.explanation || '',
          scoring_weight: q.scoringWeight ?? 1,
          question_version: q.questionVersion ?? 1,
          review_status: q.reviewStatus || 'reviewed',
          is_active: q.isActive !== false,
        },
      ])
      .select()
      .single();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const userSkillRequirements = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      skillId: row.skill_id,
      source: row.source || 'onboarding',
      isRequired: Boolean(row.is_required),
      targetDifficulty: row.target_difficulty || 'comprehensive',
      status: row.status || 'pending',
      requiredVersion: Number(row.required_version ?? 1),
      latestAttemptId: row.latest_attempt_id || null,
      bestAttemptId: row.best_attempt_id || null,
      bestScorePercent: row.best_score_percent !== null && row.best_score_percent !== undefined ? Number(row.best_score_percent) : null,
      bestProficiencyLevel: row.best_proficiency_level || null,
      latestScorePercent: row.latest_score_percent !== null && row.latest_score_percent !== undefined ? Number(row.latest_score_percent) : null,
      latestProficiencyLevel: row.latest_proficiency_level || null,
      attemptsCount: Number(row.attempts_count ?? 0),
      completedAt: row.completed_at || null,
      nextRetakeEligibleAt: row.next_retake_eligible_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async listByUser(userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_skill_requirements')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async findByUserAndSkill(userId, skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('user_skill_requirements')
      .select('*')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  /**
   * Idempotently inserts new skill requirements without invalidating or overwriting
   * any unrelated or already-completed assessment results.
   */
  async ensureSkillsForUser(
    userId,
    skills = [],
    { source = 'onboarding', isRequired = true, targetDifficulty = 'comprehensive' } = {},
    client = supabaseAdmin
  ) {
    if (!skills.length) return this.listByUser(userId, client);
    assertDb(client);

    const existing = await this.listByUser(userId, client);
    const existingSkillIds = new Set(existing.map((r) => r.skillId));
    const missing = skills.filter((s) => !existingSkillIds.has(s.id));

    if (missing.length > 0) {
      const rows = missing.map((s) => ({
        id: uuidv4(),
        user_id: userId,
        skill_id: s.id,
        source,
        is_required: Boolean(isRequired),
        target_difficulty: targetDifficulty,
        status: 'pending',
        required_version: s.assessmentVersion || 1,
      }));
      const { error } = await client
        .from('user_skill_requirements')
        .upsert(rows, { onConflict: 'user_id,skill_id', ignoreDuplicates: true });
      if (error) throw wrapAssessmentDbError(error);
    }

    return this.listByUser(userId, client);
  },

  async removePendingByUserAndSkill(userId, skillId, client = supabaseAdmin) {
    assertDb(client);
    const { data: priorAttempts, error: attErr } = await client
      .from('assessment_attempts')
      .select('id')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .limit(1);
    if (attErr) throw wrapAssessmentDbError(attErr);
    if (Array.isArray(priorAttempts) && priorAttempts.length > 0) {
      return null;
    }

    const { data, error } = await client
      .from('user_skill_requirements')
      .delete()
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .eq('status', 'pending')
      .eq('attempts_count', 0)
      .select()
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },
};

export const assessmentAttempts = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      requirementId: row.requirement_id,
      skillId: row.skill_id,
      attemptNumber: Number(row.attempt_number ?? 1),
      difficultyMode: row.difficulty_mode || 'comprehensive',
      assessmentVersion: Number(row.assessment_version ?? 1),
      status: row.status,
      questionCount: Number(row.question_count ?? 0),
      currentQuestionIndex: Number(row.current_question_index ?? 0),
      timeLimitSeconds: row.time_limit_seconds !== null && row.time_limit_seconds !== undefined ? Number(row.time_limit_seconds) : null,
      startedAt: row.started_at,
      expiresAt: row.expires_at || null,
      lastActivityAt: row.last_activity_at,
      submittedAt: row.submitted_at || null,
      durationSeconds: row.duration_seconds !== null && row.duration_seconds !== undefined ? Number(row.duration_seconds) : null,
      metadata: row.metadata || {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  },

  async startAtomic(
    {
      userId,
      requirementId,
      skillId,
      difficultyMode,
      assessmentVersion,
      timeLimitSeconds,
      cooldownMinutes,
      questionIds,
    },
    client = supabaseAdmin
  ) {
    assertDb(client);
    const { data, error } = await client.rpc('start_assessment_attempt_atomic', {
      p_user_id: userId,
      p_requirement_id: requirementId,
      p_skill_id: skillId,
      p_difficulty_mode: difficultyMode,
      p_assessment_version: assessmentVersion,
      p_time_limit_seconds: timeLimitSeconds,
      p_cooldown_minutes: cooldownMinutes,
      p_question_ids: questionIds,
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      attemptId: row?.attempt_id || null,
      resumed: Boolean(row?.resumed),
      conflictCode: row?.conflict_code || null,
      retryAfterSeconds: Number(row?.retry_after_seconds || 0),
    };
  },

  async findByIdAndUser(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempts')
      .select('*')
      .eq('id', attemptId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async listRecentlySeenQuestionIds(userId, skillId, limit = 40, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempts')
      .select('id')
      .eq('user_id', userId)
      .eq('skill_id', skillId)
      .order('started_at', { ascending: false })
      .limit(3);
    if (error) throw wrapAssessmentDbError(error);
    const recentAttemptIds = (data || []).map((a) => a.id);
    if (!recentAttemptIds.length) return new Set();

    const { data: qRows, error: qErr } = await client
      .from('assessment_attempt_questions')
      .select('question_id')
      .in('attempt_id', recentAttemptIds)
      .eq('user_id', userId)
      .limit(limit);
    if (qErr) throw wrapAssessmentDbError(qErr);
    return new Set((qRows || []).map((r) => r.question_id));
  },

  async listByUser(userId, { skillId = null, limit = 50 } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('assessment_attempts')
      .select('*')
      .eq('user_id', userId)
      .order('started_at', { ascending: false })
      .limit(Math.min(100, Math.max(1, Number(limit) || 50)));
    if (skillId) q = q.eq('skill_id', skillId);
    const { data, error } = await q;
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentAttemptQuestions = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      questionId: row.question_id,
      userId: row.user_id,
      questionOrder: Number(row.question_order ?? 0),
      questionVersion: Number(row.question_version ?? 1),
      scoringWeight: Number(row.scoring_weight ?? 1),
      topicSlug: row.topic_slug,
      difficulty: row.difficulty,
      questionType: row.question_type,
    };
  },

  async listByAttempt(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_attempt_questions')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId)
      .order('question_order', { ascending: true });
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};

export const assessmentResponses = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      attemptQuestionId: row.attempt_question_id,
      questionId: row.question_id,
      userId: row.user_id,
      answerPayload: row.answer_payload || {},
      isFlagged: Boolean(row.is_flagged),
      timeSpentSeconds: Number(row.time_spent_seconds ?? 0),
      isCorrect: row.is_correct === null || row.is_correct === undefined ? null : Boolean(row.is_correct),
      scoreRatio: row.score_ratio !== null && row.score_ratio !== undefined ? Number(row.score_ratio) : null,
      pointsEarned: row.points_earned !== null && row.points_earned !== undefined ? Number(row.points_earned) : null,
      pointsPossible: row.points_possible !== null && row.points_possible !== undefined ? Number(row.points_possible) : null,
      evaluationDetails: row.evaluation_details || null,
      savedAt: row.saved_at,
      updatedAt: row.updated_at,
    };
  },

  async listByAttempt(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_responses')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId);
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },

  async saveAnswersAtomic({ attemptId, userId, currentQuestionIndex, answers }, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client.rpc('save_assessment_answers_atomic', {
      p_attempt_id: attemptId,
      p_user_id: userId,
      p_current_question_index: currentQuestionIndex ?? null,
      p_answers: answers || [],
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      statusCode: row?.status_code || 'UNKNOWN',
      savedCount: Number(row?.saved_count || 0),
    };
  },
};

export const assessmentResults = {
  mapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      attemptId: row.attempt_id,
      userId: row.user_id,
      requirementId: row.requirement_id,
      skillId: row.skill_id,
      assessmentVersion: Number(row.assessment_version ?? 1),
      totalQuestions: Number(row.total_questions ?? 0),
      answeredQuestions: Number(row.answered_questions ?? 0),
      correctQuestions: Number(row.correct_questions ?? 0),
      rawPoints: Number(row.raw_points ?? 0),
      maxPoints: Number(row.max_points ?? 1),
      scorePercent: Number(row.score_percent ?? 0),
      passed: Boolean(row.passed),
      passingScorePercent: Number(row.passing_score_percent ?? 50),
      proficiencyLevel: row.proficiency_level,
      topicBreakdown: Array.isArray(row.topic_breakdown) ? row.topic_breakdown : [],
      difficultyBreakdown: Array.isArray(row.difficulty_breakdown) ? row.difficulty_breakdown : [],
      questionTypeBreakdown: Array.isArray(row.question_type_breakdown) ? row.question_type_breakdown : [],
      strengths: Array.isArray(row.strengths) ? row.strengths : [],
      improvementAreas: Array.isArray(row.improvement_areas) ? row.improvement_areas : [],
      recommendations: Array.isArray(row.recommendations) ? row.recommendations : [],
      durationSeconds: Number(row.duration_seconds ?? 0),
      createdAt: row.created_at,
    };
  },

  async submitAtomic({ attemptId, userId, evaluatedResponses, result, cooldownMinutes = 0 }, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client.rpc('submit_assessment_attempt_atomic', {
      p_attempt_id: attemptId,
      p_user_id: userId,
      p_evaluated_responses: evaluatedResponses,
      p_result: result,
      p_cooldown_minutes: cooldownMinutes,
    });
    if (error) throw wrapAssessmentDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      statusCode: row?.status_code || 'UNKNOWN',
      resultId: row?.result_id || null,
      gateUnlocked: Boolean(row?.gate_unlocked),
    };
  },

  async findByAttemptAndUser(attemptId, userId, client = supabaseAdmin) {
    assertDb(client);
    const { data, error } = await client
      .from('assessment_results')
      .select('*')
      .eq('attempt_id', attemptId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw wrapAssessmentDbError(error);
    return this.mapRow(data);
  },

  async listByUser(userId, { skillId = null, limit = 100 } = {}, client = supabaseAdmin) {
    assertDb(client);
    let q = client
      .from('assessment_results')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.min(200, Math.max(1, Number(limit) || 100)));
    if (skillId) q = q.eq('skill_id', skillId);
    const { data, error } = await q;
    if (error) throw wrapAssessmentDbError(error);
    return (data || []).map(this.mapRow);
  },
};
