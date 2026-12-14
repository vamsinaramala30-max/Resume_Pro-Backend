import { getBillingConfig } from '../config/plans.js';

export function normalizeRole(role) {
  const r = String(role || 'user').trim().toLowerCase();
  if (r === 'owner' || r === 'admin') return r;
  return 'user';
}

export function isAccountActive(user) {
  if (!user) return false;
  const status = String(user.accountStatus || 'active').trim().toLowerCase();
  return status === 'active';
}

export function isOwnerRole(user) {
  return normalizeRole(user?.role) === 'owner';
}

export function isAdminRole(user) {
  const role = normalizeRole(user?.role);
  return role === 'admin' || role === 'owner';
}

export function normalizePlan(plan) {
  if (!plan) return 'FREE';
  const normalized = String(plan).trim().toUpperCase();
  if (normalized === 'PREMIUM' || normalized === 'PRO_MONTHLY' || normalized === 'PRO_YEARLY') {
    return 'PRO';
  }
  return normalized;
}

export function getEffectivePlan(user) {
  if (!user) return 'FREE';
  if (isOwnerRole(user)) return 'PRO';
  return normalizePlan(user.plan);
}

export function getEffectiveSubscriptionStatus(user) {
  if (!user) return 'inactive';
  if (isOwnerRole(user)) return 'active';
  return String(user.subscriptionStatus || 'inactive').trim().toLowerCase();
}

export function isActivePremium(user) {
  if (!user) return false;
  if (isOwnerRole(user)) return true;

  const plan = getEffectivePlan(user);
  const status = getEffectiveSubscriptionStatus(user);
  if (!['PRO', 'TEAM'].includes(plan) || status !== 'active') return false;

  if (user.subscriptionEndDate) {
    const end = new Date(user.subscriptionEndDate);
    if (Number.isNaN(end.getTime())) return false;
    return end.getTime() > Date.now();
  }

  // Explicit DB grant with subscription_status = 'active' and null subscription_end_date
  return true;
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
    plan: getEffectivePlan(user),
    subscriptionStatus: getEffectiveSubscriptionStatus(user),
    subscriptionStartDate: user.subscriptionStartDate || null,
    subscriptionEndDate: user.subscriptionEndDate || null,
    isPremium: premium,
    role: normalizeRole(user.role),
    emailVerified: Boolean(user.emailVerified),
    hasPassword: Boolean(user.password),
    preferences: user.preferences || {},
    entitlements: getUserEntitlements(user),
    createdAt: user.createdAt,
    lastLogin: user.lastLogin,
    accountStatus: user.accountStatus || 'active',
  };
}
