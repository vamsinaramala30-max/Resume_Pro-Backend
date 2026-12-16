// AI Resume Assistant Service - OpenAI Integration & Validated Intelligence
import OpenAI from 'openai';
import { z } from 'zod';
import AppError from '../shared/errors/AppError.js';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import { getSystemPrompt, summarizeResumeContextForPrompt } from './prompt.service.js';
import { analyzeResumeDeterministic } from './atsAnalyzer.service.js';

let openai = null;

export function isAIConfigured() {
  const apiKey = process.env.OPENAI_API_KEY;
  return Boolean(apiKey && apiKey.trim().startsWith('sk-') && !apiKey.includes('your-'));
}

export function getConfiguredModel() {
  return (process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini').trim();
}

function getClient() {
  if (!isAIConfigured()) return null;
  if (!openai) {
    openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY.trim() });
  }
  return openai;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getModelCandidates() {
  return Array.from(
    new Set([getConfiguredModel(), 'gpt-4o-mini', 'gpt-4o'].filter(Boolean))
  );
}

export function mapProviderError(err, aborted = false) {
  if (err instanceof AppError) return err;

  if (aborted || err?.name === 'AbortError' || err?.name === 'APIUserAbortError') {
    return new AppError({
      statusCode: 504,
      code: 'AI_TIMEOUT',
      message: 'AI request timed out. Please try again.',
      expose: true,
    });
  }

  const status = err?.status || err?.statusCode;
  const msg = String(err?.message || '').toLowerCase();

  if (status === 401 || msg.includes('incorrect api key') || msg.includes('invalid_api_key')) {
    return new AppError({
      statusCode: 503,
      code: 'AI_PROVIDER_AUTH_FAILED',
      message: 'AI provider authentication failed. Please contact support or verify server API credentials.',
      expose: true,
    });
  }

  if (status === 429 || msg.includes('rate_limit') || msg.includes('quota')) {
    return new AppError({
      statusCode: 429,
      code: 'AI_PROVIDER_RATE_LIMITED',
      message: 'AI provider is currently rate-limited. Please wait a moment and retry.',
      expose: true,
    });
  }

  if (status === 400 || status === 422) {
    return new AppError({
      statusCode: 400,
      code: 'AI_BAD_REQUEST',
      message: 'AI request could not be processed with the provided input.',
      expose: true,
    });
  }

  return new AppError({
    statusCode: 502,
    code: 'AI_PROVIDER_ERROR',
    message: 'AI service is temporarily unavailable. Please retry in a moment.',
    expose: true,
  });
}

export function parseValidatedJson(rawContent, schema) {
  const cleaned = String(rawContent || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new AppError({
      statusCode: 502,
      code: 'AI_INVALID_RESPONSE',
      message: 'AI returned an unreadable response format. Please retry.',
      expose: true,
    });
  }

  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new AppError({
      statusCode: 502,
      code: 'AI_INVALID_RESPONSE',
      message: 'AI response failed output validation. Please retry.',
      expose: true,
    });
  }
  return result.data;
}

export async function chatWithUsage(
  messages,
  resumeContext = {},
  { jsonMode = false, maxTokens = 1000, temperature = 0.5, clientOverride = null } = {}
) {
  const client = clientOverride || getClient();
  if (!client) {
    throw new AppError({
      statusCode: 503,
      code: 'AI_UNAVAILABLE',
      message: 'AI assistant is not configured on this server.',
      expose: true,
    });
  }

  const systemPrompt = getSystemPrompt(resumeContext);
  const chatMessages = [{ role: 'system', content: systemPrompt }, ...messages];

  const maxRetries = Number(process.env.OPENAI_RATE_LIMIT_RETRIES ?? 2);
  const baseDelayMs = Number(process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS ?? 750);

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutMs = Number(process.env.OPENAI_REQUEST_TIMEOUT_MS || 30000);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let response;
      let usedModel = getModelCandidates()[0];
      let lastModelErr;

      for (const model of getModelCandidates()) {
        usedModel = model;
        try {
          response = await client.chat.completions.create({
            model,
            messages: chatMessages,
            temperature,
            max_tokens: maxTokens,
            ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
            signal: controller.signal,
          });
          break;
        } catch (modelErr) {
          lastModelErr = modelErr;
          const msg = modelErr?.message?.toLowerCase?.() || '';
          const status = modelErr?.status;
          const isModelProblem =
            status === 404 ||
            (status === 403 && msg.includes('model')) ||
            (msg.includes('model') && (msg.includes('not found') || msg.includes('does not exist')));
          if (!isModelProblem) throw modelErr;
        }
      }

      clearTimeout(timeout);

      if (!response) {
        throw lastModelErr || new Error('No AI response received');
      }

      const content = response.choices?.[0]?.message?.content;
      if (!content || !String(content).trim()) {
        throw new AppError({
          statusCode: 502,
          code: 'AI_INVALID_RESPONSE',
          message: 'AI returned an empty response. Please retry.',
          expose: true,
        });
      }

      return {
        content: String(content).trim(),
        model: response.model || usedModel,
        usage: {
          promptTokens: response.usage?.prompt_tokens || 0,
          completionTokens: response.usage?.completion_tokens || 0,
        },
      };
    } catch (err) {
      clearTimeout(timeout);
      lastErr = err;

      if (err?.name === 'AbortError' || err?.name === 'APIUserAbortError' || controller.signal.aborted) {
        throw mapProviderError(err, true);
      }

      const isRateLimit = err?.message?.toLowerCase?.().includes('rate_limit') || err?.status === 429;
      if (isRateLimit && attempt < maxRetries) {
        const waitMs = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 150);
        await sleep(waitMs);
        continue;
      }

      throw mapProviderError(err, false);
    }
  }

  throw mapProviderError(lastErr, false);
}

export async function chat(messages, resumeContext = {}) {
  const result = await chatWithUsage(messages, resumeContext);
  return result.content;
}

export async function* streamChat(messages, resumeContext = {}, { signal, clientOverride = null } = {}) {
  const client = clientOverride || getClient();
  if (!client) {
    throw new AppError({
      statusCode: 503,
      code: 'AI_UNAVAILABLE',
      message: 'AI assistant is not configured on this server.',
      expose: true,
    });
  }

  const systemPrompt = getSystemPrompt(resumeContext);
  const chatMessages = [{ role: 'system', content: systemPrompt }, ...messages];
  const model = getModelCandidates()[0];

  try {
    const stream = await client.chat.completions.create({
      model,
      messages: chatMessages,
      temperature: 0.6,
      max_tokens: 1000,
      stream: true,
      signal,
    });

    for await (const chunk of stream) {
      const content = chunk.choices?.[0]?.delta?.content;
      if (content) {
        yield content;
      }
    }
  } catch (err) {
    if (signal?.aborted) return;
    throw mapProviderError(err, err?.name === 'AbortError');
  }
}

// ---------- Structured Output Schemas ----------

const summaryOutputSchema = z.object({
  summary: z.string().trim().min(20).max(2000),
  rationale: z.string().trim().max(500).default('Tailored from your existing experience and skills.'),
});

const improveOutputSchema = z.object({
  improved: z.string().trim().min(2).max(5000),
  explanation: z.string().trim().max(800).default('Improved clarity, grammar, and impact phrasing.'),
  changes: z.array(z.string().trim().max(300)).max(8).default([]),
});

const skillsOutputSchema = z.object({
  groups: z
    .array(
      z.object({
        category: z.string().trim().min(1).max(80),
        skills: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(80),
              reason: z.string().trim().max(300).default('Relevant to your target role.'),
            })
          )
          .max(12),
      })
    )
    .min(1)
    .max(5),
  note: z.string().trim().max(400).default('Only add skills you have genuine experience using.'),
});

const atsAiOutputSchema = z.object({
  atsScore: z.number().min(0).max(100),
  readabilityScore: z.number().min(0).max(100),
  matchedKeywords: z.array(z.string().trim().max(100)).max(35).default([]),
  missingKeywords: z.array(z.string().trim().max(100)).max(35).default([]),
  formattingIssues: z
    .array(
      z.object({
        severity: z.enum(['high', 'medium', 'low']).default('medium'),
        section: z.string().trim().max(60).default('general'),
        issue: z.string().trim().max(300),
        fix: z.string().trim().max(300),
      })
    )
    .max(10)
    .default([]),
  suggestions: z
    .array(
      z.object({
        priority: z.enum(['high', 'medium', 'low']).default('medium'),
        title: z.string().trim().max(180),
        reason: z.string().trim().max(350),
        action: z.string().trim().max(350),
      })
    )
    .max(10)
    .default([]),
  scoreExplanation: z.string().trim().max(600).default(''),
});

const tailoringOutputSchema = z.object({
  roleSummary: z.object({
    detectedTitle: z.string().trim().max(150).default('Target Role'),
    seniority: z.string().trim().max(80).default('Not specified'),
    keyRequirements: z.array(z.string().trim().max(240)).max(10).default([]),
    coreSkills: z.array(z.string().trim().max(80)).max(15).default([]),
  }),
  matchedStrengths: z.object({
    matchingSkills: z.array(z.string().trim().max(80)).max(20).default([]),
    relevantExperience: z.array(z.string().trim().max(300)).max(8).default([]),
    alignmentNotes: z.string().trim().max(600).default(''),
  }),
  missingKeywords: z.array(z.string().trim().max(80)).max(20).default([]),
  suggestedChanges: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(80),
        targetSection: z.enum(['summary', 'experience', 'projects', 'skills']),
        targetIndex: z.number().int().min(0).max(30).nullable().default(null),
        label: z.string().trim().max(160),
        originalText: z.string().max(4000).default(''),
        suggestedText: z.string().trim().min(1).max(4000),
        suggestedItems: z.array(z.string().trim().max(80)).max(20).optional(),
        reason: z.string().trim().max(400),
      })
    )
    .max(12)
    .default([]),
});

const coverLetterOutputSchema = z.object({
  subject: z.string().trim().min(3).max(200),
  greeting: z.string().trim().min(2).max(120),
  body: z.string().trim().min(80).max(6000),
  signOff: z.string().trim().min(2).max(150),
  highlightsUsed: z.array(z.string().trim().max(240)).max(8).default([]),
});

// ---------- Phase 4 Service Methods ----------

export async function generateSummary(userProfile, { chatRunner = chatWithUsage } = {}) {
  const safeContext = summarizeResumeContextForPrompt(userProfile);
  const tone = String(userProfile?.tone || 'executive').slice(0, 40);
  const targetRole = String(
    userProfile?.targetRole || userProfile?.primaryTargetRole || userProfile?.headline || ''
  ).slice(0, 150);

  const prompt = `Create a crisp 2-4 sentence professional resume summary tailored to this candidate's actual background.
Strict rules:
- Use ONLY facts present in <USER_PROFILE>. NEVER invent companies, years of experience, degrees, certifications, tools, assessment results, or metrics not provided.
- Keep verified assessment passes clearly distinct from paid work experience; never claim professional experience solely from passing a skill assessment.
- Avoid first-person pronouns ("I", "my", "me").
- Tone: ${tone}. ${targetRole ? `Target role: ${targetRole}.` : ''}

<USER_PROFILE>
${safeContext}
</USER_PROFILE>

Return ONLY a valid JSON object with keys:
- "summary": string (2-4 crisp sentences)
- "rationale": string (1-2 sentences explaining why this framing helps with recruiters/ATS)`;

  const result = await chatRunner([{ role: 'user', content: prompt }], userProfile, {
    jsonMode: true,
    maxTokens: 600,
    temperature: 0.45,
  });

  const parsed = parseValidatedJson(result.content, summaryOutputSchema);
  return {
    content: parsed.summary,
    rationale: parsed.rationale,
    model: result.model,
    usage: result.usage,
  };
}

export async function improveContent(
  content,
  section = 'other',
  context = {},
  { mode = 'rewrite', chatRunner = chatWithUsage } = {}
) {
  const sectionGuides = {
    summary: 'Rewrite this into a compelling 2-4 sentence professional summary without first-person pronouns.',
    experience: 'Rewrite these bullet points (one bullet per line) starting with strong action verbs and preserving all true facts.',
    skills: 'Organize and refine these skills into clean, ATS-recognized comma-separated categories.',
    projects: 'Rewrite this project description using concise problem -> action -> verified outcome phrasing.',
    education: 'Refine this education entry cleanly while preserving all actual degrees, dates, and scores.',
    other: 'Improve this resume content to be crisp, recruiter-ready, and ATS-friendly.',
  };

  const modeGuides = {
    rewrite: sectionGuides[section] || sectionGuides.other,
    grammar: 'Fix spelling, grammar, punctuation, and awkward phrasing while preserving the user\'s original meaning and facts.',
    concise: 'Make this text tighter and easier to scan in 5 seconds without dropping important verified achievements.',
    impact: 'Strengthen action verbs and clarity to highlight outcomes without inventing numbers or qualifications. Use [X%] placeholders only if a metric is clearly implied but unstated.',
  };

  const instruction = modeGuides[mode] || modeGuides.rewrite;

  const prompt = `${instruction}

Strict rules:
- NEVER fabricate employers, achievements, education, certifications, assessment results, or numerical metrics not in the original text.
- NEVER claim work experience solely because a skill assessment was passed.
- Preserve factual accuracy completely.
- For experience bullets, return one bullet per line without markdown bullets or numbering prefixes.

<ORIGINAL_CONTENT>
${String(content).slice(0, 5000)}
</ORIGINAL_CONTENT>

Return ONLY a valid JSON object with keys:
- "improved": string (the improved resume text ready to apply)
- "explanation": string (brief explanation of why these improvements help)
- "changes": string[] (up to 4 short bullet points summarizing what was refined)`;

  const result = await chatRunner([{ role: 'user', content: prompt }], context, {
    jsonMode: true,
    maxTokens: 900,
    temperature: mode === 'grammar' ? 0.25 : 0.45,
  });

  const parsed = parseValidatedJson(result.content, improveOutputSchema);
  return {
    content: parsed.improved,
    explanation: parsed.explanation,
    changes: parsed.changes,
    model: result.model,
    usage: result.usage,
  };
}

export async function suggestSkills(
  resumeData,
  { targetRole = '', jobDescription = '', skillEvidence = null, careerContext = null, chatRunner = chatWithUsage } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const existingSkills = normalized.skills.flatMap((g) => g.items || []).filter(Boolean);
  const enrichedContext = {
    ...normalized,
    ...(careerContext || {}),
    ...(skillEvidence ? { skillEvidence } : {}),
  };
  const snapshot = summarizeResumeContextForPrompt(enrichedContext);

  const assessedNotOnResume = (skillEvidence?.assessed || [])
    .filter((s) => !existingSkills.some((e) => e.toLowerCase() === s.name.toLowerCase()))
    .map((s) => `${s.name} (${s.bestScorePercent ?? 'passed'}%)`);
  const expSupported = (skillEvidence?.experienceSupported || []).map((s) => s.name);
  const projSupported = (skillEvidence?.projectSupported || []).map((s) => s.name);

  const prompt = `Suggest relevant, ATS-recognized skills for this candidate based on their actual projects, experience, verified assessments, and target role.
Strict rules:
- Do NOT suggest skills already listed in Existing Skills: ${existingSkills.join(', ') || 'None'}.
- Prioritize skills already backed by Assessed Skills (${assessedNotOnResume.join(', ') || 'None'}), Experience-Supported Skills (${expSupported.join(', ') || 'None'}), or Project-Supported Skills (${projSupported.join(', ') || 'None'}), followed by target job description gaps (only so the user can review and confirm skills they genuinely possess).
- Keep assessment verification distinct from work experience; in "reason", clearly state the supporting source (e.g. "Verified via Skill Assessment", "Used in Project X", or "Requested in JD — confirm only if proficient").
- Return 2-3 clean categories (e.g., "Verified & Assessed", "Project & Experience Tools", "Job Target Gaps").

<CANDIDATE_RESUME>
${snapshot}
</CANDIDATE_RESUME>
${targetRole ? `\nTarget Role: ${String(targetRole).slice(0, 150)}` : ''}
${jobDescription ? `\n<JOB_DESCRIPTION>\n${String(jobDescription).slice(0, 4000)}\n</JOB_DESCRIPTION>` : ''}

Return ONLY a valid JSON object with keys:
- "groups": [{ "category": string, "skills": [{ "name": string, "reason": string }] }]
- "note": string`;

  const result = await chatRunner([{ role: 'user', content: prompt }], enrichedContext, {
    jsonMode: true,
    maxTokens: 850,
    temperature: 0.4,
  });

  const parsed = parseValidatedJson(result.content, skillsOutputSchema);
  return {
    ...parsed,
    model: result.model,
    usage: result.usage,
  };
}

export async function analyzeATS(
  resumeData,
  jobDescription = '',
  { skillEvidence = null, careerContext = null, chatRunner = chatWithUsage } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const baseline = analyzeResumeDeterministic(normalized, jobDescription, { skillEvidence });
  const enrichedContext = {
    ...normalized,
    ...(careerContext || {}),
    ...(skillEvidence ? { skillEvidence } : {}),
  };
  const snapshot = summarizeResumeContextForPrompt(enrichedContext);

  const prompt = `Analyze this resume for ATS compatibility, readability, section completeness, formatting compatibility${jobDescription ? ', and alignment with the target job description' : ''}.
Use the deterministic baseline diagnostics below as factual grounding:
- structureScore=${baseline.structureScore}
- sectionCompletenessScore=${baseline.sectionCompletenessScore}
- formattingScore=${baseline.formattingScore}
- readabilityScore=${baseline.readabilityScore}
- keywordRelevanceScore=${baseline.keywordRelevanceScore}
${baseline.keywordMatchScore !== null ? `- keywordMatchScore=${baseline.keywordMatchScore} (${baseline.keywordCoverage.matchedCount}/${baseline.keywordCoverage.totalCount} JD keywords)` : ''}
NEVER invent achievements, work experience, education, certifications, or assessment results. Do not claim assessment passes equal work experience or guarantee ATS passage.

<CANDIDATE_RESUME>
${snapshot}
</CANDIDATE_RESUME>
${jobDescription ? `\n<JOB_DESCRIPTION>\n${String(jobDescription).slice(0, 4500)}\n</JOB_DESCRIPTION>` : ''}

Return ONLY a valid JSON object with keys:
- "atsScore": integer 0-100 (realistic, transparent compatibility estimate)
- "readabilityScore": integer 0-100
- "matchedKeywords": string[] (keywords present in both resume and target role/JD)
- "missingKeywords": string[] (important keywords from JD/target role missing from resume)
- "formattingIssues": [{ "severity": "high"|"medium"|"low", "section": string, "issue": string, "fix": string }]
- "suggestions": [{ "priority": "high"|"medium"|"low", "title": string, "reason": string, "action": string }]
- "scoreExplanation": string (clear explanation of the score and biggest levers to raise it)`;

  const result = await chatRunner([{ role: 'user', content: prompt }], enrichedContext, {
    jsonMode: true,
    maxTokens: 1100,
    temperature: 0.3,
  });

  const aiParsed = parseValidatedJson(result.content, atsAiOutputSchema);

  // Merge deterministic diagnostics + AI semantic analysis cleanly
  const mergedMatched = Array.from(new Set([...baseline.matchedKeywords, ...aiParsed.matchedKeywords])).slice(0, 30);
  const matchedLower = new Set(mergedMatched.map((k) => k.toLowerCase()));
  const mergedMissing = Array.from(
    new Set([...baseline.missingKeywords, ...aiParsed.missingKeywords])
  )
    .filter((k) => !matchedLower.has(k.toLowerCase()))
    .slice(0, 30);

  const mergedFormatting = [...baseline.formattingIssues];
  for (const fmt of aiParsed.formattingIssues) {
    if (!mergedFormatting.some((m) => m.issue.toLowerCase() === fmt.issue.toLowerCase())) {
      mergedFormatting.push(fmt);
    }
  }

  const mergedSuggestions = [...aiParsed.suggestions];
  for (const s of baseline.suggestions) {
    if (!mergedSuggestions.some((m) => m.title.toLowerCase() === s.title.toLowerCase())) {
      mergedSuggestions.push(s);
    }
  }

  // Blend deterministic baseline (40%) and AI semantic assessment (60%) for transparent stability
  const blendedAts = Math.round(baseline.atsScore * 0.4 + aiParsed.atsScore * 0.6);
  const blendedReadability = Math.round(baseline.readabilityScore * 0.4 + aiParsed.readabilityScore * 0.6);

  return {
    atsScore: Math.min(100, Math.max(0, blendedAts)),
    readabilityScore: Math.min(100, Math.max(0, blendedReadability)),
    structureScore: baseline.structureScore,
    sectionCompletenessScore: baseline.sectionCompletenessScore,
    formattingScore: baseline.formattingScore,
    keywordRelevanceScore: baseline.keywordRelevanceScore,
    keywordMatchScore: baseline.keywordMatchScore,
    breakdown: baseline.breakdown,
    criteriaBreakdown: baseline.criteriaBreakdown,
    readabilityMetrics: baseline.readabilityMetrics,
    matchedKeywords: mergedMatched,
    missingKeywords: mergedMissing,
    assessedNotOnResumeMatches: baseline.assessedNotOnResumeMatches,
    relevantProjects: baseline.relevantProjects,
    relevantExperience: baseline.relevantExperience,
    keywordCoverage: baseline.keywordCoverage,
    missingInformation: baseline.missingInformation,
    formattingIssues: mergedFormatting.slice(0, 10),
    sectionIssues: baseline.sectionIssues,
    suggestions: mergedSuggestions.slice(0, 8),
    scoreExplanation: aiParsed.scoreExplanation || baseline.scoreExplanation,
    disclaimer: baseline.disclaimer,
    _meta: { model: result.model, usage: result.usage },
  };
}

export async function tailorResumeToJob(
  resumeData,
  jobDescription,
  { targetRole = '', skillEvidence = null, careerContext = null, chatRunner = chatWithUsage } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const baseline = analyzeResumeDeterministic(normalized, jobDescription, { skillEvidence, targetRole });
  const enrichedContext = {
    ...normalized,
    ...(careerContext || {}),
    ...(skillEvidence ? { skillEvidence } : {}),
  };

  const experienceBlock = (normalized.experience || []).slice(0, 6).map((e, idx) => ({
    index: idx,
    role: e.role,
    company: e.company,
    bullets: e.bullets || [],
  }));

  const projectBlock = (normalized.projects || []).slice(0, 5).map((p, idx) => ({
    index: idx,
    name: p.name,
    techStack: p.techStack || [],
    description: p.description,
    bullets: p.bullets || [],
  }));

  const assessedNotes = (skillEvidence?.assessed || [])
    .map((s) => `${s.name} (${s.bestScorePercent ?? 'passed'}%, ${s.proficiencyBand || 'assessed'})`)
    .join(', ');

  const prompt = `You are tailoring a candidate's resume to a specific job description for user review.
Strict integrity rules:
1. NEVER invent achievements, work experience, employers, degrees, certifications, project ownership, assessment results, or fake metrics.
2. NEVER treat an assessment pass as work experience; keep assessed skills distinct from work history.
3. Only suggest rewrites of existing summary, experience entries (referencing exact targetIndex), project entries (referencing exact targetIndex), or candidate-supported skills.
4. For "skills" suggestions, prioritize verified Assessed Skills not yet on the resume or JD keywords the candidate truly knows.
5. Keep "originalText" accurate to the provided resume text.

<CANDIDATE_RESUME>
Summary: ${normalized.summary.content || '(empty)'}
Experience: ${JSON.stringify(experienceBlock)}
Projects: ${JSON.stringify(projectBlock)}
Existing Skills: ${JSON.stringify(normalized.skills.map((g) => ({ category: g.category, items: g.items })))}
Verified Assessed Skills (quiz proficiency only): ${assessedNotes || 'None'}
</CANDIDATE_RESUME>

${targetRole ? `Target Role Hint: ${String(targetRole).slice(0, 150)}` : ''}
<JOB_DESCRIPTION>
${String(jobDescription).slice(0, 6000)}
</JOB_DESCRIPTION>

Return ONLY a valid JSON object with keys:
- "roleSummary": { "detectedTitle": string, "seniority": string, "keyRequirements": string[], "coreSkills": string[] }
- "matchedStrengths": { "matchingSkills": string[], "relevantExperience": string[], "alignmentNotes": string }
- "missingKeywords": string[]
- "suggestedChanges": [{ "id": string, "targetSection": "summary"|"experience"|"projects"|"skills", "targetIndex": number|null, "label": string, "originalText": string, "suggestedText": string, "suggestedItems": string[] (optional for skills), "reason": string }]`;

  const result = await chatRunner([{ role: 'user', content: prompt }], enrichedContext, {
    jsonMode: true,
    maxTokens: 1400,
    temperature: 0.35,
  });

  const parsed = parseValidatedJson(result.content, tailoringOutputSchema);

  // Ensure missingKeywords also includes deterministic gaps if omitted
  const missingKeywords = Array.from(
    new Set([...(parsed.missingKeywords || []), ...baseline.missingKeywords])
  ).slice(0, 20);

  return {
    ...parsed,
    missingKeywords,
    baselineMatchScore: baseline.keywordMatchScore,
    keywordCoverage: baseline.keywordCoverage,
    relevantProjects: baseline.relevantProjects,
    relevantExperience: baseline.relevantExperience,
    assessedNotOnResumeMatches: baseline.assessedNotOnResumeMatches,
    missingInformation: baseline.missingInformation,
    disclaimer: baseline.disclaimer,
    _meta: { model: result.model, usage: result.usage },
  };
}

export async function generateCoverLetter(
  resumeData,
  {
    jobDescription = '',
    targetRole = '',
    companyName = '',
    hiringManager = '',
    tone = 'professional',
    additionalNotes = '',
    skillEvidence = null,
    careerContext = null,
    chatRunner = chatWithUsage,
  } = {}
) {
  const normalized = normalizeResumePayload(resumeData);
  const enrichedContext = {
    ...normalized,
    ...(careerContext || {}),
    ...(skillEvidence ? { skillEvidence } : {}),
  };
  const snapshot = summarizeResumeContextForPrompt(enrichedContext);
  const candidateName = normalized.basics?.fullName || 'Candidate';

  const prompt = `Write a tailored, authentic cover letter grounded strictly in the candidate's actual resume.
Strict rules:
- Use ONLY real experiences, projects, skills, and education from <CANDIDATE_RESUME>. NEVER invent past employers, awards, assessment results, or fake metrics.
- Never claim a skill assessment pass equals paid work experience.
- Tone: ${tone}.
- Length: 250–380 words across 3–4 crisp paragraphs in "body".
- Explain clearly why the candidate's real experience fits the role/company without guaranteeing outcomes.

<CANDIDATE_RESUME>
${snapshot}
</CANDIDATE_RESUME>

Target Role: ${String(targetRole || normalized.meta?.targetRole || normalized.basics?.headline || 'Target Position').slice(0, 150)}
Company Name: ${String(companyName || 'Hiring Team').slice(0, 150)}
Hiring Manager: ${String(hiringManager || 'Hiring Manager').slice(0, 120)}
${additionalNotes ? `Candidate Notes: ${String(additionalNotes).slice(0, 600)}` : ''}
${jobDescription ? `<JOB_DESCRIPTION>\n${String(jobDescription).slice(0, 5000)}\n</JOB_DESCRIPTION>` : ''}

Return ONLY a valid JSON object with keys:
- "subject": string (e.g., "Application for Senior Backend Engineer — ${candidateName}")
- "greeting": string (e.g., "Dear Hiring Manager,")
- "body": string (the main paragraphs separated by blank lines)
- "signOff": string (e.g., "Sincerely,\\n${candidateName}")
- "highlightsUsed": string[] (2-5 actual resume highlights referenced in the letter)`;

  const result = await chatRunner([{ role: 'user', content: prompt }], enrichedContext, {
    jsonMode: true,
    maxTokens: 1100,
    temperature: 0.5,
  });

  const parsed = parseValidatedJson(result.content, coverLetterOutputSchema);
  return {
    ...parsed,
    _meta: { model: result.model, usage: result.usage },
  };
}

export async function suggestMetrics(role, industry) {
  const prompt = `Suggest 5 concise, quantifiable resume bullet templates for a ${role} in ${industry}. Use [X%] / [$Y] / [N] placeholders so the candidate can fill in their real verified metrics.`;
  return chatWithUsage([{ role: 'user', content: prompt }], { role, industry });
}

export default {
  isAIConfigured,
  getConfiguredModel,
  mapProviderError,
  parseValidatedJson,
  chat,
  chatWithUsage,
  streamChat,
  improveContent,
  suggestSkills,
  tailorResumeToJob,
  analyzeATS,
  generateSummary,
  generateCoverLetter,
  suggestMetrics,
  getClient,
};
