import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

function userOrIpKey(req) {
  if (req.user?.id) return `user:${req.user.id}`;
  return ipKeyGenerator(req.ip || '127.0.0.1');
}

export const authLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many login attempts. Try again later.' } },
});

export const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many code requests. Try again later.' } },
});

export const passwordResetLimiter = rateLimit({
  windowMs: 20 * 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many reset attempts. Try again later.' } },
});

export function createAiLimiter(overrides = {}) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 40,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: userOrIpKey,
    handler: (req, res) => {
      const resetMs = req.rateLimit?.resetTime
        ? new Date(req.rateLimit.resetTime).getTime() - Date.now()
        : 60_000;
      const retryAfterSeconds = Math.max(1, Math.ceil(resetMs / 1000));
      if (!res.getHeader('Retry-After')) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
      }
      res.status(429).json({
        ok: false,
        success: false,
        error: {
          code: 'RATE_LIMITED',
          message: `Too many AI requests. Please wait ${retryAfterSeconds}s and try again.`,
          details: {
            source: 'application_rate_limit',
            retryAfterSeconds,
          },
        },
      });
    },
    ...overrides,
  });
}

export const aiLimiter = createAiLimiter();

export const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many contact submissions. Please try again later.' } },
});

export const subscriberLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many subscription requests. Please try again later.' } },
});

export const publicShareLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again shortly.' } },
});

export const importLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many document imports. Please try again shortly.' } },
});

export const paymentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many payment requests. Please try again shortly.' } },
});

export const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many session refresh requests. Please try again shortly.' } },
});

export const assessmentReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many assessment requests. Please slow down.' } },
});

export const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many file uploads. Please try again later.' } },
});

export const assessmentStartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many assessment start attempts. Please wait a moment.' } },
});

export const assessmentAnswerLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many answer save requests. Please wait a moment.' } },
});

export const assessmentSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many submission requests. Please try again shortly.' } },
});

export const adminReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many admin read requests. Please slow down.' } },
});

export const adminWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many admin write requests. Please wait a moment.' } },
});

export const adminMfaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many MFA verification attempts. Please wait 15 minutes.' } },
});
