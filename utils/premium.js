import { getBillingConfig } from '../config/plans.js';

export function normalizeRole(role) {
  const r = String(role || 'user').trim().toLowerCase();
  if (r === 'admin') return 'admin';
  return 'user';
}

export function isAccountActive(user) {
  if (!user) return false;
  const status = String(user.accountStatus || 'active').trim().toLowerCase();
  return status === 'active';
}

export function isAdminRole(user) {
  return normalizeRole(user?.role) === 'admin';
}

export function isFounderUser(user) {
  if (!user) return false;
  if (user.isFounderLifetime === true || user.isFounder === true) return true;
  const tier = String(user.entitlementTier || '').trim().toUpperCase();
  if (tier === 'FOUNDER') return true;
  const plan = String(user.plan || '').trim().toUpperCase();
  return plan === 'FOUNDER';
}

// Backward-compatible alias: strictly checks Founder product entitlement, NEVER admin privileges.
export function isOwnerRole(user) {
  return isFounderUser(user);
}

export function normalizePlan(plan) {
  if (!plan) return 'FREE';
  const normalized = String(plan).trim().toUpperCase();
  if (normalized === 'FOUNDER') return 'FOUNDER';
  if (normalized === 'PREMIUM' || normalized === 'PRO_MONTHLY' || normalized === 'PRO_YEARLY') {
    return 'PRO';
  }
  return normalized;
}

export function getEntitlementTier(user) {
  if (!user) return 'FREE';
  if (isFounderUser(user)) return 'FOUNDER';
  if (!isActivePremium(user)) return 'FREE';
  const tier = String(user.entitlementTier || '').trim().toUpperCase();
  if (['PRO_MONTHLY', 'PRO_YEARLY', 'PRO', 'TEAM'].includes(tier)) return tier;
  const plan = normalizePlan(user.plan);
  if (plan === 'PRO' || plan === 'TEAM') return plan;
  return 'FREE';
}

export function getEffectivePlan(user) {
  if (!user) return 'FREE';
  if (isFounderUser(user)) return 'FOUNDER';
  return isActivePremium(user) ? normalizePlan(user.plan) : 'FREE';
}

export function getEffectiveSubscriptionStatus(user) {
  if (!user) return 'inactive';
  if (isFounderUser(user)) return 'active';
  const plan = normalizePlan(user.plan);
  const startDate = user.subscriptionStartDate ? new Date(user.subscriptionStartDate).getTime() : null;
  const endDate = user.subscriptionEndDate ? new Date(user.subscriptionEndDate).getTime() : null;
  if (
    ['PRO', 'TEAM'].includes(plan) &&
    startDate !== null &&
    Number.isFinite(startDate) &&
    startDate > Date.now()
  ) {
    return 'pending';
  }
  if (
    ['PRO', 'TEAM'].includes(plan) &&
    endDate !== null &&
    Number.isFinite(endDate) &&
    endDate <= Date.now()
  ) {
    return 'expired';
  }
  return String(user.subscriptionStatus || 'inactive').trim().toLowerCase();
}

export function isActivePremium(user) {
  if (!user || !isAccountActive(user)) return false;
  if (isFounderUser(user)) return true;

  const plan = normalizePlan(user.plan);
  const status = getEffectiveSubscriptionStatus(user);
  if (!['PRO', 'TEAM'].includes(plan)) return false;
  if (!['active', 'canceled'].includes(status)) return false;

  if (user.subscriptionEndDate) {
    const end = new Date(user.subscriptionEndDate);
    if (Number.isNaN(end.getTime())) return false;
    return end.getTime() > Date.now();
  }

  if (user.subscriptionStartDate) {
    const start = new Date(user.subscriptionStartDate);
    if (Number.isNaN(start.getTime()) || start.getTime() > Date.now()) return false;
  }

  // Only active (non-canceled) manual grants without an end date remain active
  return status === 'active';
}

export function getUserEntitlements(user) {
  const config = getBillingConfig();
  const premium = isActivePremium(user);
  return premium
    ? config.plans.PRO_MONTHLY.entitlements
    : config.plans.FREE.entitlements;
}

export function getEffectiveUserResponse(user) {
  if (!user) return null;
  const premium = isActivePremium(user);
  const founder = isFounderUser(user);
  const role = normalizeRole(user.role);
  return {
    id: user.id,
    name: user.name || '',
    email: user.email,
    phone: user.phone || '',
    bio: user.bio || '',
    location: user.location || '',
    profession: user.profession || '',
    avatar: user.avatar || null,
    provider: user.provider || 'email',
    plan: founder ? 'FOUNDER' : premium ? getEffectivePlan(user) : 'FREE',
    entitlementTier: founder ? 'FOUNDER' : premium ? getEntitlementTier(user) : 'FREE',
    isFounder: founder,
    isFounderLifetime: founder,
    subscriptionStatus: getEffectiveSubscriptionStatus(user),
    subscriptionStartDate: user.subscriptionStartDate || null,
    subscriptionEndDate: founder ? null : (user.subscriptionEndDate || null),
    cancelAtPeriodEnd: founder ? false : Boolean(user.cancelAtPeriodEnd),
    isPremium: premium,
    isAdmin: role === 'admin',
    role,
    emailVerified: Boolean(user.emailVerified),
    hasPassword: Boolean(user.password),
    preferences: user.preferences || {},
    entitlements: getUserEntitlements(user),
    createdAt: user.createdAt,
    lastLogin: user.lastLogin,
    accountStatus: user.accountStatus || 'active',
  };
}
