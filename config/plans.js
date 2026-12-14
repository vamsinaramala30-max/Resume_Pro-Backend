// Canonical subscription plans, pricing (INR primary, configurable), and entitlements

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const CURRENCY_META = {
  INR: { symbol: '₹', locale: 'en-IN', minorUnitFactor: 100 },
  USD: { symbol: '$', locale: 'en-US', minorUnitFactor: 100 },
  EUR: { symbol: '€', locale: 'en-IE', minorUnitFactor: 100 },
  GBP: { symbol: '£', locale: 'en-GB', minorUnitFactor: 100 },
};

export function getBillingConfig() {
  const currency = (process.env.RAZORPAY_CURRENCY || 'INR').trim().toUpperCase();
  const meta = CURRENCY_META[currency] || { symbol: `${currency} `, locale: 'en-US', minorUnitFactor: 100 };

  const proMonthlyPaise = toPositiveInt(
    process.env.PRO_MONTHLY_PRICE_PAISE || process.env.PRO_PRICE_PAISE,
    99900
  );
  const proYearlyPaise = toPositiveInt(process.env.PRO_YEARLY_PRICE_PAISE, 799900);

  return {
    currency,
    symbol: meta.symbol,
    locale: meta.locale,
    minorUnitFactor: meta.minorUnitFactor,
    limits: {
      freeMaxResumes: toPositiveInt(process.env.MAX_FREE_RESUMES, 3),
      freeAiDailyLimit: toPositiveInt(process.env.FREE_AI_DAILY_LIMIT, 10),
      proAiDailyLimit: toPositiveInt(process.env.PRO_AI_DAILY_LIMIT, 150),
    },
    plans: {
      FREE: {
        id: 'FREE',
        dbPlan: 'FREE',
        name: 'Starter',
        billingCycle: 'forever',
        durationDays: null,
        amountMinor: 0,
        amountMajor: 0,
        currency,
        symbol: meta.symbol,
        description: 'Build clean ATS-ready resumes and export PDFs.',
        entitlements: {
          maxResumes: toPositiveInt(process.env.MAX_FREE_RESUMES, 3),
          aiDailyLimit: toPositiveInt(process.env.FREE_AI_DAILY_LIMIT, 10),
          premiumTemplates: false,
          versionHistory: false,
          priorityAi: false,
        },
        features: [
          `Up to ${toPositiveInt(process.env.MAX_FREE_RESUMES, 3)} cloud-saved resumes`,
          '3 ATS-safe Free templates',
          'Live split-screen A4 preview',
          'PDF & print export',
          `${toPositiveInt(process.env.FREE_AI_DAILY_LIMIT, 10)} AI assistant requests/day`,
        ],
      },
      PRO_MONTHLY: {
        id: 'PRO_MONTHLY',
        dbPlan: 'PRO',
        name: 'Pro Monthly',
        billingCycle: 'monthly',
        durationDays: 30,
        amountMinor: proMonthlyPaise,
        amountMajor: Math.round((proMonthlyPaise / meta.minorUnitFactor) * 100) / 100,
        currency,
        symbol: meta.symbol,
        popular: true,
        description: 'Full template library, higher AI limits, and version snapshots.',
        entitlements: {
          maxResumes: null,
          aiDailyLimit: toPositiveInt(process.env.PRO_AI_DAILY_LIMIT, 150),
          premiumTemplates: true,
          versionHistory: true,
          priorityAi: true,
        },
        features: [
          'Unlimited cloud resumes & duplicates',
          'All 9 Free + Premium templates',
          `${toPositiveInt(process.env.PRO_AI_DAILY_LIMIT, 150)} AI requests/day`,
          'Resume version snapshots & restore',
          'AI summary, bullet rewrite & ATS analysis',
        ],
      },
      PRO_YEARLY: {
        id: 'PRO_YEARLY',
        dbPlan: 'PRO',
        name: 'Pro Yearly',
        billingCycle: 'yearly',
        durationDays: 365,
        amountMinor: proYearlyPaise,
        amountMajor: Math.round((proYearlyPaise / meta.minorUnitFactor) * 100) / 100,
        currency,
        symbol: meta.symbol,
        description: 'Best value for year-round job search and career growth.',
        entitlements: {
          maxResumes: null,
          aiDailyLimit: toPositiveInt(process.env.PRO_AI_DAILY_LIMIT, 150),
          premiumTemplates: true,
          versionHistory: true,
          priorityAi: true,
        },
        features: [
          'Everything in Pro Monthly for 12 months',
          '33% savings vs monthly billing',
          'Unlimited cloud resumes & version history',
          'Priority support',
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
