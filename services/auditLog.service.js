import logEvent from '../shared/logging/logger.js';
import { securityAuditLogs } from '../lib/db.js';

const SENSITIVE_KEY_PATTERN = /password|token|secret|otp|signature|credential|cookie|authorization|apikey|api_key/i;

export function sanitizeAuditMetadata(input, depth = 0) {
  if (input === null || input === undefined) return {};
  if (depth > 4) return '[TRUNCATED]';
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) =>
      typeof item === 'object' && item !== null ? sanitizeAuditMetadata(item, depth + 1) : item
    );
  }
  if (typeof input !== 'object') return input;

  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) continue;
    if (v === undefined) continue;
    if (typeof v === 'object' && v !== null) {
      out[k] = sanitizeAuditMetadata(v, depth + 1);
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 300);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function recordSecurityAudit({
  userId = null,
  actorId = null,
  eventType,
  status = 'success',
  req = null,
  metadata = {},
  auditRepo = securityAuditLogs,
} = {}) {
  if (!eventType) return null;
  const safeMeta = sanitizeAuditMetadata(metadata);
  const ipAddress = req?.ip ? String(req.ip).slice(0, 64) : null;
  const userAgent = req?.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 240) : null;

  logEvent({
    level: status === 'failure' || status === 'rejected' ? 'warn' : 'info',
    message: `AUDIT:${eventType}`,
    requestId: req?.requestId,
    extra: {
      userId,
      actorId,
      status,
      ...safeMeta,
    },
  });

  if (!auditRepo?.record) return null;
  try {
    return await auditRepo.record({
      userId,
      actorId,
      eventType,
      status,
      ipAddress,
      userAgent,
      metadata: safeMeta,
    });
  } catch {
    // Non-blocking: missing table before migration 013 or mocked unit tests must not break request flow
    return null;
  }
}

export default {
  recordSecurityAudit,
  sanitizeAuditMetadata,
};
