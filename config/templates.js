import AppError from '../shared/errors/AppError.js';
import { isActivePremium } from '../utils/premium.js';

export const FREE_TEMPLATE_IDS = new Set(['ats', 'corporate', 'minimal']);
export const PREMIUM_TEMPLATE_IDS = new Set([
  'modern',
  'royal',
  'luxury',
  'creative',
  'executive',
  'sleek',
]);

export const TEMPLATE_CATALOG = [
  { id: 'ats', name: 'Basic ATS Template', category: 'free', premium: false, layout: 'single-ats' },
  { id: 'corporate', name: 'Professional Template', category: 'free', premium: false, layout: 'single-executive' },
  { id: 'minimal', name: 'Minimal Template', category: 'free', premium: false, layout: 'single-minimal' },
  { id: 'modern', name: 'Modern Gradient Template', category: 'premium', premium: true, layout: 'two-column' },
  { id: 'royal', name: 'Royal Template', category: 'premium', premium: true, layout: 'two-column' },
  { id: 'luxury', name: 'Luxury Template', category: 'premium', premium: true, layout: 'two-column-left' },
  { id: 'creative', name: 'Creative Portfolio Template', category: 'premium', premium: true, layout: 'two-column-sidebar' },
  { id: 'executive', name: 'Executive Template', category: 'premium', premium: true, layout: 'single-executive' },
  { id: 'sleek', name: 'Premium ATS Collection', category: 'premium', premium: true, layout: 'two-column' },
];

export function normalizeTemplateId(templateId, fallback = 'ats') {
  const id = String(templateId || '').trim().toLowerCase();
  if (!id) return fallback;
  if (id === 'classic') return 'corporate';
  return id;
}

export function isPremiumTemplate(templateId) {
  return PREMIUM_TEMPLATE_IDS.has(normalizeTemplateId(templateId));
}

/**
 * Enforces premium template entitlements on backend writes while preserving
 * backward compatibility for existing resumes whose template was already saved
 * (e.g. legacy `template_id` column default `'modern'`).
 */
export function assertTemplateAccess(user, nextTemplateId, existingTemplateId = null) {
  const normalizedNext = normalizeTemplateId(nextTemplateId, 'ats');
  if (!isPremiumTemplate(normalizedNext)) return normalizedNext;
  if (isActivePremium(user)) return normalizedNext;

  const normalizedExisting = existingTemplateId ? normalizeTemplateId(existingTemplateId, 'ats') : null;
  if (normalizedExisting && normalizedExisting === normalizedNext) {
    return normalizedNext;
  }

  throw new AppError({
    statusCode: 403,
    code: 'PREMIUM_TEMPLATE_REQUIRED',
    message: `Upgrade to Pro to use the "${normalizedNext}" template.`,
    expose: true,
  });
}
