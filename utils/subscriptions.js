export function addDaysFromNow(days, baseDate = new Date()) {
  const ms = Number(days) * 24 * 60 * 60 * 1000;
  const baseMs = baseDate instanceof Date ? baseDate.getTime() : new Date(baseDate).getTime();
  return new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + ms);
}

/**
 * Extends a user's subscription end date without forfeiting remaining paid days
 * when renewing early or upgrading from Monthly to Yearly.
 */
export function extendSubscriptionEndDate(user, durationDays, now = new Date()) {
  const nowMs = now.getTime();
  const status = String(user?.subscriptionStatus || '').trim().toLowerCase();
  let baseMs = nowMs;

  if (['active', 'canceled'].includes(status) && user?.subscriptionEndDate) {
    const existingEndMs = new Date(user.subscriptionEndDate).getTime();
    if (Number.isFinite(existingEndMs) && existingEndMs > nowMs) {
      baseMs = existingEndMs;
    }
  }

  return addDaysFromNow(durationDays, new Date(baseMs));
}

export function getPlanFromBody(bodyPlan) {
  if (!bodyPlan) return null;
  const p = String(bodyPlan).toUpperCase();
  if (p === 'PRO' || p === 'TEAM') return p;
  return null;
}
