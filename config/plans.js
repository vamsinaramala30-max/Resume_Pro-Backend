// Canonical subscription plans, fixed INR prices, and entitlements

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function getBillingConfig() {
  const currency = 'INR';
  const symbol = '₹';
  const minorUnitFactor = 100;
  const freeResumeLimit = toPositiveInt(process.env.MAX_FREE_RESUMES, 3);
  const freeAiLimit = toPositiveInt(process.env.FREE_AI_DAILY_LIMIT, 10);
  const premiumAiLimit = toPositiveInt(process.env.PRO_AI_DAILY_LIMIT, 150);

  return {
    currency,
    symbol,
    locale: 'en-IN',
    minorUnitFactor,
    limits: {
      freeMaxResumes: freeResumeLimit,
      freeAiDailyLimit: freeAiLimit,
      proAiDailyLimit: premiumAiLimit,
    },
    plans: {
      FREE: {
        id: 'FREE',
        dbPlan: 'FREE',
        name: 'Free',
        billingCycle: 'forever',
        durationDays: null,
        amountMinor: 0,
        amountMajor: 0,
        currency,
        symbol,
        purchasable: false,
        description: 'Free resume building with ATS-safe templates and exports.',
        entitlements: {
          maxResumes: freeResumeLimit,
          aiDailyLimit: freeAiLimit,
          premiumTemplates: false,
          versionHistory: false,
          priorityAi: false,
        },
        features: [
          `Up to ${freeResumeLimit} cloud-saved resumes`,
          'Free ATS-safe templates',
          'Live split-screen A4 preview',
          'PDF and print export',
          `${freeAiLimit} AI assistant requests per day`,
        ],
      },
      PRO_MONTHLY: {
        id: 'PRO_MONTHLY',
        dbPlan: 'PRO',
        name: 'Premium Monthly',
        billingCycle: 'monthly',
        durationDays: 30,
        amountMinor: 4900,
        amountMajor: 49,
        currency,
        symbol,
        purchasable: true,
        popular: true,
        description: 'Premium access for 30 days. This one-time purchase does not auto-renew.',
        entitlements: {
          maxResumes: null,
          aiDailyLimit: premiumAiLimit,
          premiumTemplates: true,
          versionHistory: true,
          priorityAi: true,
        },
        features: [
          'Unlimited cloud-saved resumes',
          'All Free and Premium templates',
          `${premiumAiLimit} AI assistant requests per day`,
          'Resume version snapshots and restore',
          'Premium writing and career tools',
        ],
      },
      PRO_YEARLY: {
        id: 'PRO_YEARLY',
        dbPlan: 'PRO',
        name: 'Premium Yearly',
        billingCycle: 'yearly',
        durationDays: 365,
        amountMinor: 49900,
        amountMajor: 499,
        currency,
        symbol,
        purchasable: true,
        description: 'Premium access for 365 days. This one-time purchase does not auto-renew.',
        entitlements: {
          maxResumes: null,
          aiDailyLimit: premiumAiLimit,
          premiumTemplates: true,
          versionHistory: true,
          priorityAi: true,
        },
        features: [
          'Everything in Premium Monthly for 365 days',
          'Unlimited cloud-saved resumes',
          'All Free and Premium templates',
          `${premiumAiLimit} AI assistant requests per day`,
          'Resume version snapshots and restore',
        ],
      },
      FOUNDER: {
        id: 'FOUNDER',
        dbPlan: 'PRO',
        name: 'Founder Premium',
        billingCycle: 'lifetime',
        durationDays: null,
        amountMinor: 0,
        amountMajor: 0,
        currency,
        symbol,
        purchasable: false,
        description: 'Owner-only lifetime Premium entitlement. Not available for purchase.',
        entitlements: {
          maxResumes: null,
          aiDailyLimit: premiumAiLimit,
          premiumTemplates: true,
          versionHistory: true,
          priorityAi: true,
        },
        features: [
          'All Premium features for life',
          'Owner account only',
          'No administrator privileges',
        ],
      },
    },
  };
}

export function resolveCheckoutPlan(planInput) {
  const key = String(planInput || '').trim().toUpperCase();
  const { plans } = getBillingConfig();
  if (key === 'PRO' || key === 'PRO_MONTHLY' || key === 'PREMIUM') {
    return plans.PRO_MONTHLY;
  }
  if (key === 'PRO_YEARLY' || key === 'YEARLY') {
    return plans.PRO_YEARLY;
  }
  return null;
}
