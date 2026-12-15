import AppError from '../shared/errors/AppError.js';
import { aiUsageLogs } from '../lib/db.js';
import { getEffectivePlan, getUserEntitlements, isActivePremium } from '../utils/premium.js';

const memoryUsageCounts = new Map(); // `${userId}:${yyyy-mm-dd}` -> number
const inFlightCounts = new Map(); // userId -> number

function getUtcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function getNextUtcMidnightIso(now = new Date()) {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
  return next.toISOString();
}

export function isMissingUsageTableError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table')
  );
}

export function clearMemoryQuotaState() {
  memoryUsageCounts.clear();
  inFlightCounts.clear();
}

async function readUsedToday(userId, usageRepo = aiUsageLogs) {
  const dayKey = `${userId}:${getUtcDayKey()}`;
  try {
    const dbCount = await usageRepo.countTodayByUser(userId);
    return { count: Number(dbCount) || 0, storageMode: 'database' };
  } catch (err) {
    if (isMissingUsageTableError(err)) {
      return { count: memoryUsageCounts.get(dayKey) || 0, storageMode: 'memory_fallback' };
    }
    throw new AppError({
      statusCode: 503,
      code: 'AI_QUOTA_UNAVAILABLE',
      message: 'Unable to verify AI usage quota right now. Please try again shortly.',
      expose: true,
    });
  }
}

export async function getUserAiUsage(user, { usageRepo = aiUsageLogs } = {}) {
  const entitlements = getUserEntitlements(user);
  const dailyLimit = entitlements.aiDailyLimit || 10;
  const { count, storageMode } = await readUsedToday(user.id, usageRepo);
  const inFlight = inFlightCounts.get(user.id) || 0;
  const effectiveUsed = count + inFlight;

  return {
    used: count,
    inFlight,
    limit: dailyLimit,
    remaining: Math.max(0, dailyLimit - effectiveUsed),
    plan: getEffectivePlan(user),
    isPremium: isActivePremium(user),
    resetsAt: getNextUtcMidnightIso(),
    storageMode,
  };
}

/**
 * Reserves an in-flight quota slot before calling the AI provider.
 * Quota is ONLY committed if `commit()` is called after a valid AI response.
 * Calling `release()` on error/timeout/abort frees the slot with zero quota deduction.
 */
export async function reserveAiQuotaSlot(user, { usageRepo = aiUsageLogs } = {}) {
  const entitlements = getUserEntitlements(user);
  const dailyLimit = entitlements.aiDailyLimit || 10;
  const { count, storageMode } = await readUsedToday(user.id, usageRepo);
  const currentInFlight = inFlightCounts.get(user.id) || 0;

  if (count + currentInFlight >= dailyLimit) {
    const isPro = isActivePremium(user);
    throw new AppError({
      statusCode: 429,
      code: 'AI_QUOTA_EXCEEDED',
      message: isPro
        ? `Daily AI limit reached (${dailyLimit} requests/day). Quota resets at midnight UTC.`
        : `Daily AI limit reached (${dailyLimit} requests/day). Upgrade to Pro for ${150} requests/day.`,
      expose: true,
      details: {
        used: count,
        limit: dailyLimit,
        remaining: 0,
        resetsAt: getNextUtcMidnightIso(),
      },
    });
  }

  inFlightCounts.set(user.id, currentInFlight + 1);
  let settled = false;

  return {
    userId: user.id,
    dailyLimit,
    storageMode,
    async commit({ endpoint, model, promptTokens = 0, completionTokens = 0 } = {}) {
      if (settled) return null;
      settled = true;

      const cur = inFlightCounts.get(user.id) || 1;
      if (cur <= 1) inFlightCounts.delete(user.id);
      else inFlightCounts.set(user.id, cur - 1);

      const dayKey = `${user.id}:${getUtcDayKey()}`;
      if (storageMode === 'memory_fallback') {
        memoryUsageCounts.set(dayKey, (memoryUsageCounts.get(dayKey) || 0) + 1);
      } else {
        try {
          await usageRepo.record({
            userId: user.id,
            endpoint,
            model: model || 'gpt-4o-mini',
            promptTokens,
            completionTokens,
            status: 'success',
          });
        } catch (err) {
          if (isMissingUsageTableError(err)) {
            memoryUsageCounts.set(dayKey, (memoryUsageCounts.get(dayKey) || 0) + 1);
          }
          // Best-effort post-success recording; do not fail user's already-generated response
        }
      }

      return getUserAiUsage(user, { usageRepo }).catch(() => ({
        used: count + 1,
        limit: dailyLimit,
        remaining: Math.max(0, dailyLimit - (count + 1)),
        plan: getEffectivePlan(user),
        isPremium: isActivePremium(user),
        resetsAt: getNextUtcMidnightIso(),
      }));
    },
    release() {
      if (settled) return;
      settled = true;
      const cur = inFlightCounts.get(user.id) || 1;
      if (cur <= 1) inFlightCounts.delete(user.id);
      else inFlightCounts.set(user.id, cur - 1);
    },
  };
}

export default {
  getUserAiUsage,
  reserveAiQuotaSlot,
  isMissingUsageTableError,
  clearMemoryQuotaState,
  getNextUtcMidnightIso,
};
