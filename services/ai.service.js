// AI Resume Assistant Service - OpenAI Integration
import OpenAI from 'openai';
import { getSystemPrompt } from './prompt.service.js';

let openai = null;

export function isAIConfigured() {
  const apiKey = process.env.OPENAI_API_KEY;
  return Boolean(apiKey && apiKey.trim().startsWith('sk-'));
}

function getClient() {
  if (!openai) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || !apiKey.trim().startsWith('sk-')) {
      return null;
    }
    openai = new OpenAI({ apiKey: apiKey.trim() });
  }
  return openai;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getModelCandidates() {
  return Array.from(
    new Set([process.env.OPENAI_CHAT_MODEL || 'gpt-4o-mini', 'gpt-4o-mini', 'gpt-4o'].filter(Boolean))
  );
}

export async function chatWithUsage(messages, resumeContext = {}, { jsonMode = false, maxTokens = 1000 } = {}) {
  const client = getClient();
  if (!client) {
    const err = new Error('AI service is unavailable. Please configure OPENAI_API_KEY.');
    err.statusCode = 503;
    throw err;
  }

  const systemPrompt = getSystemPrompt(resumeContext);
  const chatMessages = [{ role: 'system', content: systemPrompt }, ...messages];

  const maxRetries = Number(process.env.OPENAI_RATE_LIMIT_RETRIES || 2);
  const baseDelayMs = Number(process.env.OPENAI_RATE_LIMIT_BASE_DELAY_MS || 750);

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
            temperature: 0.6,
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
            msg.includes('model') ||
            msg.includes('not found') ||
            msg.includes('does not exist') ||
            status === 404 ||
            status === 403;
          if (!isModelProblem) throw modelErr;
        }
      }

      clearTimeout(timeout);

      if (!response) {
        throw lastModelErr || new Error('No AI response received');
      }

      const content = response.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('Empty response from AI');
      }

      return {
        content,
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
        const timeoutErr = new Error('AI request timed out. Please try again.');
        timeoutErr.statusCode = 504;
        throw timeoutErr;
      }

      const isRateLimit = err?.message?.toLowerCase?.().includes('rate_limit') || err?.status === 429;
      if (isRateLimit && attempt < maxRetries) {
        const waitMs = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 200);
        await sleep(waitMs);
        continue;
      }

      if (isRateLimit) {
        const rateErr = new Error('AI rate limit exceeded. Please try again shortly.');
        rateErr.statusCode = 429;
        throw rateErr;
      }

      throw err;
    }
  }

  throw lastErr || new Error('Unable to get AI response');
}

export async function chat(messages, resumeContext = {}) {
  const result = await chatWithUsage(messages, resumeContext);
  return result.content;
}

export async function* streamChat(messages, resumeContext = {}, { signal } = {}) {
  const client = getClient();
  if (!client) {
    throw new Error('AI service is unavailable. Please configure OPENAI_API_KEY.');
  }

  const systemPrompt = getSystemPrompt(resumeContext);
  const chatMessages = [{ role: 'system', content: systemPrompt }, ...messages];
  const model = getModelCandidates()[0];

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
}

export async function improveContent(content, section, context = {}) {
  const sectionGuides = {
    summary: 'Rewrite this into a compelling 2-4 sentence professional summary focused on measurable impact and role alignment. Avoid first-person pronouns.',
    experience: 'Rewrite these bullet points into concise, high-impact achievement statements starting with strong action verbs and quantifiable metrics where realistic.',
    skills: 'Organize and refine these skills into clean, ATS-recognized comma-separated categories.',
    projects: 'Rewrite this project description using concise problem -> action -> measurable outcome bullets.',
    education: 'Refine this education entry cleanly with relevant coursework or academic honors.',
    other: 'Improve this resume content to be crisp, recruiter-ready, and ATS-friendly.',
  };

  const prompt = `${sectionGuides[section] || sectionGuides.other}

Current content:
${content}

Return ONLY the improved resume text ready to paste directly into the resume field (no conversational filler).`;

  return chatWithUsage([{ role: 'user', content: prompt }], context);
}

export async function analyzeATS(resumeData, jobDescription = '') {
  const prompt = `Analyze this resume for ATS optimization${jobDescription ? ' against the target job description' : ''}.
Return a valid JSON object ONLY with keys:
- atsScore (integer 0-100)
- readabilityScore (integer 0-100)
- matchedKeywords (string[])
- missingKeywords (string[])
- suggestions (string[])

Resume data:
${JSON.stringify(resumeData).slice(0, 12000)}
${jobDescription ? `\nTarget Job Description:\n${String(jobDescription).slice(0, 4000)}` : ''}`;

  const result = await chatWithUsage([{ role: 'user', content: prompt }], {}, { jsonMode: true, maxTokens: 900 });

  try {
    const parsed = JSON.parse(result.content);
    return { ...parsed, _meta: { model: result.model, usage: result.usage } };
  } catch {
    return {
      atsScore: 70,
      readabilityScore: 75,
      matchedKeywords: [],
      missingKeywords: [],
      suggestions: ['Unable to parse structured ATS analysis. Please try again.'],
      _meta: { model: result.model, usage: result.usage },
    };
  }
}

export async function generateSummary(userProfile) {
  const prompt = `Create a crisp 2-4 sentence professional resume summary tailored to this profile.
Profile: ${JSON.stringify(userProfile).slice(0, 6000)}
Rules: Highlight experience, core skills, and measurable impact. Avoid first-person pronouns. Return ONLY the summary text.`;

  return chatWithUsage([{ role: 'user', content: prompt }], userProfile);
}

export async function suggestMetrics(role, industry) {
  const prompt = `Suggest 5 concise, quantifiable resume bullet templates for a ${role} in ${industry}. Return a short bulleted list with [X%] / [$Y] placeholders where appropriate.`;
  return chatWithUsage([{ role: 'user', content: prompt }], { role, industry });
}

export default {
  isAIConfigured,
  chat,
  chatWithUsage,
  streamChat,
  improveContent,
  analyzeATS,
  generateSummary,
  suggestMetrics,
  getClient,
};
