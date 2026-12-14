import { computeResumeAtsHeuristic, normalizeResumePayload } from '../schemas/resume.schema.js';

export const actionVerbs = {
  leadership: ['Led', 'Directed', 'Spearheaded', 'Mentored', 'Orchestrated', 'Championed'],
  technical: ['Architected', 'Engineered', 'Developed', 'Automated', 'Deployed', 'Optimized'],
  impact: ['Accelerated', 'Increased', 'Reduced', 'Delivered', 'Scaled', 'Generated'],
};

export function analyzeSection(section, data) {
  if (!data) {
    return { completeness: 0, quality: 0, missing: ['Section content is empty'], suggestions: [], score: 0 };
  }

  if (section === 'full') {
    const normalized = normalizeResumePayload(data);
    const score = computeResumeAtsHeuristic(normalized);
    return { completeness: score, quality: score, missing: [], suggestions: [], score };
  }

  const text = typeof data === 'string' ? data.trim() : JSON.stringify(data);
  const words = text.split(/\s+/).filter(Boolean).length;
  const hasNumbers = /\d+%|\$\d+|\d+\+/.test(text);
  const suggestions = [];
  if (words < 15) suggestions.push('Add more specific details and context.');
  if (!hasNumbers && (section === 'experience' || section === 'projects')) {
    suggestions.push('Include measurable metrics (%, $, time saved, scale).');
  }
  const score = Math.min(100, (words >= 15 ? 60 : words * 4) + (hasNumbers ? 40 : 20));
  return { completeness: score, quality: score, missing: [], suggestions, score };
}

export function getSuggestions(section, data) {
  return analyzeSection(section, data).suggestions;
}

export default { analyzeSection, getSuggestions, actionVerbs };
