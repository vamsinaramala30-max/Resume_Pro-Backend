import express from 'express';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';

import { users, securityAuditLogs } from '../lib/db.js';
import { validateBody } from '../middleware/validate.js';
import asyncHandler from '../middleware/asyncHandler.js';
import authMiddleware from '../middleware/auth.js';
import { authLoginLimiter, otpLimiter, passwordResetLimiter, refreshLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import { sendVerifyEmailOtp, sendForgotPasswordOtp } from '../email/index.js';
import {
  hashToken,
  createTokens,
  clearAuthCookies,
  setRefreshCookie,
  verifyJwtToken,
} from '../services/authTokens.js';
import {
  generateOtp6,
  hashOtp,
  createOrReplaceOtpToken,
  verifyOtpToken,
  deleteOtpTokenById,
} from '../services/otpTokens.service.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import { isOriginAllowed } from '../config/security.js';
import logEvent from '../shared/logging/logger.js';
import { getEffectiveUserResponse, isAccountActive, normalizeRole } from '../utils/premium.js';

const ALLOWED_PREFERENCE_KEYS = new Set(['notifications', 'privacy', 'theme', 'editorPrefs']);

const preferencesSchema = z
  .record(z.string(), z.unknown())
  .refine((prefs) => Object.keys(prefs).every((k) => ALLOWED_PREFERENCE_KEYS.has(k)), {
    message: 'Unsupported preference key',
  })
  .refine((prefs) => JSON.stringify(prefs).length <= 4096, {
    message: 'Preferences payload is too large',
  });

function assertSafeCookieOrigin(req) {
  if (process.env.NODE_ENV !== 'production') return;
  const origin = req.headers.origin;
  if (origin) {
    if (!isOriginAllowed(origin)) {
      throw new AppError({
        statusCode: 403,
        code: 'CSRF_BLOCKED',
        message: 'Cross-origin request blocked.',
        expose: true,
      });
    }
    return;
  }
  const referer = req.headers.referer;
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin)) {
        throw new AppError({
          statusCode: 403,
          code: 'CSRF_BLOCKED',
          message: 'Cross-origin request blocked.',
          expose: true,
        });
      }
      return;
    } catch (err) {
      if (err instanceof AppError) throw err;
    }
  }
  throw new AppError({
    statusCode: 403,
    code: 'CSRF_BLOCKED',
    message: 'Origin or Referer header required for cookie-authenticated request.',
    expose: true,
  });
}

export function createAuthRouter(deps = {}) {
  const usersRepo = deps.users || users;
  const auditRepo = deps.securityAuditLogs || securityAuditLogs;
  const sendVerifyEmail = deps.sendVerifyEmailOtp || sendVerifyEmailOtp;
  const sendForgotEmail = deps.sendForgotPasswordOtp || sendForgotPasswordOtp;
  const otpCreateOrReplace = deps.createOrReplaceOtpToken || createOrReplaceOtpToken;
  const otpVerify = deps.verifyOtpToken || verifyOtpToken;
  const otpDeleteById = deps.deleteOtpTokenById || deleteOtpTokenById;
  const verifyGoogleIdToken = deps.verifyGoogleIdToken;
  const authMw = deps.authMiddleware || authMiddleware;

  const router = express.Router();

  function getJwtSecrets() {
    const jwtSecret = process.env.JWT_SECRET;
    const refreshSecret = process.env.JWT_REFRESH_SECRET;
    if (!jwtSecret || !refreshSecret) {
      throw new AppError({
        statusCode: 500,
        code: 'CONFIG_ERROR',
        message: 'JWT secrets are not configured',
      });
    }
    return { jwtSecret, refreshSecret };
  }

  function getGoogleClient() {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) return null;
    return new OAuth2Client(clientId);
  }

  // Fallback in-memory lockout store for unknown emails or repos without DB lockout fields
  const accountLockoutStore = new Map();
  const LOCKOUT_DURATION = Number(process.env.LOCKOUT_DURATION_MS || 15 * 60 * 1000);
  const MAX_FAILED_ATTEMPTS = Number(process.env.MAX_FAILED_ATTEMPTS || 5);

  function checkAccountLockout(email, user = null) {
    if (user?.lockedUntil) {
      const dbLockedMs = new Date(user.lockedUntil).getTime();
      if (Number.isFinite(dbLockedMs) && dbLockedMs > Date.now()) {
        return { locked: true, remainingMs: dbLockedMs - Date.now() };
      }
    }
    const lockout = accountLockoutStore.get(email);
    if (!lockout) return { locked: false };
    if (lockout.lockedUntil > Date.now()) {
      return { locked: true, remainingMs: lockout.lockedUntil - Date.now() };
    }
    if (lockout.lockedUntil > 0) {
      accountLockoutStore.delete(email);
    }
    return { locked: false };
  }

  async function recordFailedAttempt(email, user = null) {
    const existingMem = accountLockoutStore.get(email) || { failedAttempts: 0, lockedUntil: 0, lastAttemptAt: 0 };
    const dbAttempts = Number(user?.failedLoginAttempts || 0);
    const prevAttempts = Math.max(existingMem.failedAttempts, dbAttempts);
    const newFailedAttempts = prevAttempts + 1;
    const locked = newFailedAttempts >= MAX_FAILED_ATTEMPTS;
    const now = Date.now();
    const lockedUntilMs = locked ? now + LOCKOUT_DURATION : 0;
    if (accountLockoutStore.size >= 10000 && !accountLockoutStore.has(email)) {
      const oldestKey = accountLockoutStore.keys().next().value;
      if (oldestKey !== undefined) accountLockoutStore.delete(oldestKey);
    }
    accountLockoutStore.set(email, { failedAttempts: newFailedAttempts, lockedUntil: lockedUntilMs, lastAttemptAt: now });

    if (user?.id) {
      await usersRepo
        .update(user.id, {
          failedLoginAttempts: newFailedAttempts,
          lockedUntil: locked ? new Date(lockedUntilMs).toISOString() : null,
        })
        .catch(() => {});
    }
    return { failedAttempts: newFailedAttempts, locked };
  }

  async function clearAccountLockout(email, user = null) {
    accountLockoutStore.delete(email);
    if (user?.id && (user.failedLoginAttempts || user.lockedUntil)) {
      await usersRepo
        .update(user.id, {
          failedLoginAttempts: 0,
          lockedUntil: null,
        })
        .catch(() => {});
    }
  }

  setInterval(() => {
    const now = Date.now();
    for (const [email, lockout] of accountLockoutStore.entries()) {
      const expiredLock = lockout.lockedUntil > 0 && now > lockout.lockedUntil;
      const stalePartial = lockout.lockedUntil === 0 && now - (lockout.lastAttemptAt || 0) > LOCKOUT_DURATION;
      if (expiredLock || stalePartial) accountLockoutStore.delete(email);
    }
  }, 5 * 60 * 1000).unref();

  function assertAccountActive(user) {
    if (!isAccountActive(user)) {
      throw new AppError({
        statusCode: 403,
        code: 'ACCOUNT_SUSPENDED',
        message: 'Your account is suspended or inactive. Contact support for assistance.',
        expose: true,
      });
    }
  }

  async function issueAndSendOtp({
    user,
    tokenType,
    sendFn,
    limitMessage,
    deliveryErrorMessage,
  }) {
    const otp = generateOtp6();
    const otpHash = await hashOtp(otp);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const tokenRes = await otpCreateOrReplace({
      userId: user.id,
      tokenType,
      otp,
      otpHash,
      expiresAt,
    });

    if (!tokenRes.ok) {
      throw new AppError({
        statusCode: 429,
        code: tokenRes.reason,
        message:
          tokenRes.reason === 'COOLDOWN'
            ? `Please wait ${tokenRes.remainingSeconds}s before requesting another code.`
            : limitMessage,
        expose: true,
      });
    }

    try {
      await sendFn({ toEmail: user.email, otp });
    } catch (err) {
      // Roll back unsent OTP row so a delivery failure does not trap the user in a 60s cooldown
      await otpDeleteById({ tokenType, tokenId: tokenRes.row?.id }).catch(() => {});
      logEvent({ level: 'error', message: `Failed to send ${tokenType} email: ${err.message}` });
      throw new AppError({
        statusCode: 502,
        code: 'EMAIL_DELIVERY_FAILED',
        message: deliveryErrorMessage,
        expose: true,
      });
    }
  }

  async function issueSessionForUser(res, user, rememberMe = true, repo = usersRepo) {
    assertAccountActive(user);
    const { jwtSecret, refreshSecret } = getJwtSecrets();
    const role = normalizeRole(user.role);
    const tokenVersion = Number(user.tokenVersion ?? 0);
    const { accessToken, refreshToken } = createTokens(
      user.id,
      user.email,
      role,
      jwtSecret,
      refreshSecret,
      rememberMe,
      tokenVersion
    );

    const updated = await repo.update(user.id, {
      refreshTokenHash: hashToken(refreshToken),
      lastLogin: new Date().toISOString(),
    });

    setRefreshCookie(res, refreshToken, rememberMe);
    return {
      token: accessToken,
      user: getEffectiveUserResponse(updated || user),
    };
  }

  // ===== Health & OAuth Config =====
  router.get('/health', (req, res) => res.json({ ok: true, service: 'auth' }));
  router.get('/test', (req, res) => res.json({ ok: true, message: 'Auth API is running' }));
  router.get('/config', (req, res) => {
    const googleClientId = process.env.GOOGLE_CLIENT_ID || null;
    res.json({
      ok: true,
      googleEnabled: Boolean(googleClientId),
      googleClientId,
    });
  });

  // ===== Register =====
  const registerSchema = z.object({
    name: z.string().trim().min(1, 'Name is required').max(100),
    email: z.string().trim().email('Invalid email address').toLowerCase(),
    password: z.string().min(6, 'Password must be at least 6 characters').max(100),
    rememberMe: z.boolean().optional(),
  });

  router.post(
    '/register',
    authLoginLimiter,
    validateBody(registerSchema),
    asyncHandler(async (req, res) => {
      const { name, email, password } = req.body;

      const existing = await usersRepo.findByEmail(email);
      if (existing) {
        throw new AppError({
          statusCode: 400,
          code: 'USER_EXISTS',
          message: 'An account with this email already exists',
          expose: true,
        });
      }

      const passwordHash = await bcrypt.hash(password, 12);
      let user;
      try {
        user = await usersRepo.create({
          name,
          email,
          password: passwordHash,
          provider: 'email',
          isVerified: false,
          emailVerified: false,
          role: 'user',
          plan: 'FREE',
          entitlementTier: 'FREE',
          isFounderLifetime: false,
          subscriptionStatus: 'inactive',
          tokenVersion: 0,
        });
      } catch (err) {
        if (err?.code === '23505') {
          throw new AppError({
            statusCode: 400,
            code: 'USER_EXISTS',
            message: 'An account with this email already exists',
            expose: true,
          });
        }
        throw err;
      }

      logEvent({ level: 'info', message: 'New user registered (unverified)', extra: { userId: user.id } });

      let verificationSent = false;
      let emailDeliveryUnavailable = false;
      try {
        await issueAndSendOtp({
          user,
          tokenType: 'emailVerification',
          sendFn: sendVerifyEmail,
          limitMessage: 'Resend limit reached. Try again later.',
          deliveryErrorMessage: 'Unable to deliver verification code. Check email configuration.',
        });
        verificationSent = true;
        await recordSecurityAudit({
          userId: user.id,
          actorId: user.id,
          eventType: 'EMAIL_VERIFICATION_SENT',
          req,
          metadata: { source: 'register' },
          auditRepo,
        });
      } catch (err) {
        emailDeliveryUnavailable = true;
        await recordSecurityAudit({
          userId: user.id,
          actorId: user.id,
          eventType: 'EMAIL_VERIFICATION_SENT',
          status: 'failure',
          req,
          metadata: { source: 'register', reason: err?.code || 'EMAIL_DELIVERY_FAILED' },
          auditRepo,
        });
      }

      res.status(201).json({
        ok: true,
        needsVerification: true,
        verificationSent,
        emailDeliveryUnavailable,
        message: verificationSent
          ? 'Account created. Please enter the 6-digit verification code sent to your email.'
          : 'Account created, but verification email could not be delivered right now. Your account remains unverified until verification is completed.',
        user: getEffectiveUserResponse(user),
      });
    })
  );

  // ===== Login with password =====
  const loginSchema = z.object({
    email: z.string().trim().email('Invalid email address').toLowerCase(),
    password: z.string().min(1, 'Password is required').max(100),
    rememberMe: z.boolean().optional(),
  });

  router.post(
    '/login',
    authLoginLimiter,
    validateBody(loginSchema),
    asyncHandler(async (req, res) => {
      const { email, password, rememberMe = true } = req.body;
      const user = await usersRepo.findByEmail(email);

      const lockout = checkAccountLockout(email, user);
      if (lockout.locked) {
        await recordSecurityAudit({
          userId: user?.id || null,
          eventType: 'LOGIN_FAILED',
          status: 'rejected',
          req,
          metadata: { reason: 'ACCOUNT_LOCKED' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 429,
          code: 'ACCOUNT_LOCKED',
          message: 'Too many failed attempts. Account temporarily locked for 15 minutes.',
          expose: true,
        });
      }

      if (!user || !user.password) {
        await recordFailedAttempt(email, user);
        await recordSecurityAudit({
          userId: user?.id || null,
          eventType: 'LOGIN_FAILED',
          status: 'failure',
          req,
          metadata: { reason: 'INVALID_CREDENTIALS' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
          expose: true,
        });
      }

      const valid = await bcrypt.compare(password, user.password);
      if (!valid) {
        const lockoutResult = await recordFailedAttempt(email, user);
        await recordSecurityAudit({
          userId: user.id,
          eventType: lockoutResult.locked ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED',
          status: 'failure',
          req,
          metadata: { failedAttempts: lockoutResult.failedAttempts },
          auditRepo,
        });
        if (lockoutResult.locked) {
          logEvent({ level: 'warn', message: 'Account locked due to failed attempts', extra: { userId: user.id } });
          throw new AppError({
            statusCode: 429,
            code: 'ACCOUNT_LOCKED',
            message: 'Too many failed attempts. Account temporarily locked.',
            expose: true,
          });
        }
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password',
          expose: true,
        });
      }

      assertAccountActive(user);

      if (!user.emailVerified) {
        await recordSecurityAudit({
          userId: user.id,
          eventType: 'LOGIN_FAILED',
          status: 'rejected',
          req,
          metadata: { reason: 'EMAIL_NOT_VERIFIED' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 403,
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Please verify your email address before signing in.',
          expose: true,
        });
      }

      await clearAccountLockout(email, user);
      const session = await issueSessionForUser(res, user, rememberMe, usersRepo);
      logEvent({ level: 'info', message: 'User logged in', extra: { userId: user.id } });

      res.json({ ok: true, ...session });
    })
  );

  // ===== Google OAuth Sign-In (ID Token Verification) =====
  const googleAuthSchema = z.object({
    credential: z.string().min(20, 'Google credential token is required'),
    rememberMe: z.boolean().optional(),
  });

  router.post(
    '/google',
    authLoginLimiter,
    validateBody(googleAuthSchema),
    asyncHandler(async (req, res) => {
      const client = verifyGoogleIdToken ? null : getGoogleClient();
      const clientId = process.env.GOOGLE_CLIENT_ID;
      if ((!client && !verifyGoogleIdToken) || !clientId) {
        throw new AppError({
          statusCode: 503,
          code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
          message: 'Google Sign-In is not configured on the server.',
          expose: true,
        });
      }

      let payload;
      try {
        if (verifyGoogleIdToken) {
          payload = await verifyGoogleIdToken(req.body.credential, clientId);
        } else {
          const ticket = await client.verifyIdToken({
            idToken: req.body.credential,
            audience: clientId,
          });
          payload = ticket.getPayload();
        }
      } catch {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_GOOGLE_TOKEN',
          message: 'Google authentication failed or token expired.',
          expose: true,
        });
      }

      if (!payload?.email || !payload.email_verified || !payload.sub) {
        throw new AppError({
          statusCode: 401,
          code: 'UNVERIFIED_GOOGLE_EMAIL',
          message: 'A verified Google email address is required.',
          expose: true,
        });
      }

      if (payload.aud && payload.aud !== clientId) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_GOOGLE_TOKEN',
          message: 'Google token audience mismatch.',
          expose: true,
        });
      }
      if (payload.iss && !['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_GOOGLE_TOKEN',
          message: 'Invalid Google token issuer.',
          expose: true,
        });
      }
      if (payload.exp && Number(payload.exp) * 1000 <= Date.now()) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_GOOGLE_TOKEN',
          message: 'Google authentication token has expired.',
          expose: true,
        });
      }

      const email = payload.email.trim().toLowerCase();
      const googleId = String(payload.sub);
      const name = payload.name || email.split('@')[0];
      const avatar = payload.picture || null;

      const userByGoogle = await usersRepo.findByGoogleId(googleId);
      const userByEmail = await usersRepo.findByEmail(email);

      if (userByGoogle && userByEmail && userByGoogle.id !== userByEmail.id) {
        await recordSecurityAudit({
          userId: userByEmail.id,
          eventType: 'OAUTH_LINK_REJECTED',
          status: 'rejected',
          req,
          metadata: { reason: 'OAUTH_ACCOUNT_CONFLICT' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 409,
          code: 'OAUTH_LINK_CONFLICT',
          message: 'This Google account is already linked to a different profile.',
          expose: true,
        });
      }

      let user = userByGoogle || userByEmail;

      if (!user) {
        user = await usersRepo.create({
          name,
          email,
          provider: 'google',
          googleId,
          avatar,
          isVerified: true,
          emailVerified: true,
          role: 'user',
          plan: 'FREE',
          entitlementTier: 'FREE',
          isFounderLifetime: false,
          subscriptionStatus: 'inactive',
          tokenVersion: 0,
        });
        await recordSecurityAudit({
          userId: user.id,
          actorId: user.id,
          eventType: 'OAUTH_LINKED',
          req,
          metadata: { provider: 'google', newAccount: true },
          auditRepo,
        });
      } else {
        assertAccountActive(user);
        if (user.googleId && user.googleId !== googleId) {
          await recordSecurityAudit({
            userId: user.id,
            eventType: 'OAUTH_LINK_REJECTED',
            status: 'rejected',
            req,
            metadata: { reason: 'DIFFERENT_GOOGLE_ID_ALREADY_LINKED' },
            auditRepo,
          });
          throw new AppError({
            statusCode: 409,
            code: 'OAUTH_LINK_CONFLICT',
            message: 'This email is already linked to another Google account.',
            expose: true,
          });
        }

        const isNewLink = !user.googleId;
        const updates = {
          googleId: user.googleId || googleId,
          avatar: user.avatar || avatar,
          name: user.name || name,
          emailVerified: true,
          isVerified: true,
        };
        // Prevent pre-hijacking: if an account was created unverified with a password and now
        // the true owner authenticates via Google for the first time, revoke prior credentials.
        if (!user.emailVerified && !user.googleId && user.password) {
          updates.password = null;
          updates.refreshTokenHash = null;
          updates.tokenVersion = Number(user.tokenVersion ?? 0) + 1;
        }
        user = await usersRepo.update(user.id, updates);
        if (isNewLink) {
          await recordSecurityAudit({
            userId: user.id,
            actorId: user.id,
            eventType: 'OAUTH_LINKED',
            req,
            metadata: { provider: 'google', newAccount: false },
            auditRepo,
          });
        }
      }

      await clearAccountLockout(email, user);
      const session = await issueSessionForUser(res, user, req.body.rememberMe !== false, usersRepo);
      logEvent({ level: 'info', message: 'User authenticated via Google', extra: { userId: user.id } });

      res.json({ ok: true, ...session });
    })
  );

  // ===== Email Verification OTP =====
  const verifyEmailSchema = z.object({
    email: z.string().trim().email().toLowerCase(),
    otp: z.string().length(6).regex(/^\d+$/),
  });

  router.post(
    '/verify-email',
    otpLimiter,
    validateBody(verifyEmailSchema),
    asyncHandler(async (req, res) => {
      const { email, otp } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || !isAccountActive(user) || user.emailVerified) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_OTP',
          message: 'Invalid or expired verification code.',
          expose: true,
        });
      }

      const check = await otpVerify({ userId: user.id, tokenType: 'emailVerification', otp });
      if (!check.ok) {
        await recordSecurityAudit({
          userId: user.id,
          eventType: 'EMAIL_VERIFIED',
          status: 'failure',
          req,
          metadata: { reason: check.reason },
          auditRepo,
        });
        const msg =
          check.reason === 'OTP_LOCKED'
            ? 'Too many failed attempts. Please request a new code.'
            : 'Invalid or expired verification code.';
        throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
      }

      await usersRepo.update(user.id, { emailVerified: true, isVerified: true });
      await recordSecurityAudit({
        userId: user.id,
        actorId: user.id,
        eventType: 'EMAIL_VERIFIED',
        req,
        auditRepo,
      });
      res.json({ ok: true, verified: true, message: 'Email verified successfully' });
    })
  );

  const resendVerifySchema = z.object({
    email: z.string().trim().email().toLowerCase(),
  });

  router.post(
    '/resend-verify',
    otpLimiter,
    validateBody(resendVerifySchema),
    asyncHandler(async (req, res) => {
      const { email } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || user.emailVerified || !isAccountActive(user)) {
        return res.json({ ok: true, message: 'If the email exists and is unverified, a verification code has been sent.' });
      }

      await issueAndSendOtp({
        user,
        tokenType: 'emailVerification',
        sendFn: sendVerifyEmail,
        limitMessage: 'Resend limit reached. Try again later.',
        deliveryErrorMessage: 'Unable to deliver verification code. Check email configuration.',
      });

      await recordSecurityAudit({
        userId: user.id,
        actorId: user.id,
        eventType: 'EMAIL_VERIFICATION_SENT',
        req,
        metadata: { source: 'resend' },
        auditRepo,
      });

      res.json({ ok: true, message: 'If the email exists and is unverified, a verification code has been sent.' });
    })
  );

  // ===== Email login: Request OTP =====
  const emailLoginRequestSchema = z.object({
    email: z.string().trim().email().toLowerCase(),
  });

  router.post(
    '/email-login-request',
    otpLimiter,
    validateBody(emailLoginRequestSchema),
    asyncHandler(async (req, res) => {
      const { email } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || !isAccountActive(user)) {
        return res.json({ ok: true, message: 'If the email exists, a verification code has been sent.' });
      }

      await issueAndSendOtp({
        user,
        tokenType: 'emailVerification',
        sendFn: sendVerifyEmail,
        limitMessage: 'Resend limit reached. Please try again later.',
        deliveryErrorMessage: 'Unable to deliver verification code. Check email configuration.',
      });

      res.json({ ok: true, message: 'If the email exists, a verification code has been sent.' });
    })
  );

  // ===== Email login: Verify OTP =====
  const emailLoginVerifySchema = z.object({
    email: z.string().trim().email().toLowerCase(),
    otp: z.string().length(6).regex(/^\d+$/),
    rememberMe: z.boolean().optional(),
  });

  router.post(
    '/email-login-verify',
    otpLimiter,
    validateBody(emailLoginVerifySchema),
    asyncHandler(async (req, res) => {
      const { email, otp, rememberMe = true } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || !isAccountActive(user)) {
        throw new AppError({ statusCode: 401, code: 'INVALID_OTP', message: 'Invalid or expired verification code', expose: true });
      }

      const check = await otpVerify({ userId: user.id, tokenType: 'emailVerification', otp });
      if (!check.ok) {
        const msg =
          check.reason === 'OTP_LOCKED'
            ? 'Too many failed attempts. Please request a new code.'
            : 'Invalid or expired verification code.';
        throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
      }

      const wasUnverified = !user.emailVerified;
      await clearAccountLockout(email, user);
      const updatedUser = await usersRepo.update(user.id, { emailVerified: true, isVerified: true });
      if (wasUnverified) {
        await recordSecurityAudit({
          userId: user.id,
          actorId: user.id,
          eventType: 'EMAIL_VERIFIED',
          req,
          metadata: { source: 'email_otp_login' },
          auditRepo,
        });
      }
      const session = await issueSessionForUser(res, updatedUser || user, rememberMe, usersRepo);
      logEvent({ level: 'info', message: 'User logged in via OTP', extra: { userId: user.id } });

      res.json({ ok: true, ...session });
    })
  );

  // ===== Forgot password: Request reset =====
  const forgotPasswordSchema = z.object({
    email: z.string().trim().email().toLowerCase(),
  });

  router.post(
    '/forgot-password',
    passwordResetLimiter,
    validateBody(forgotPasswordSchema),
    asyncHandler(async (req, res) => {
      const { email } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || !isAccountActive(user)) {
        return res.json({ ok: true, message: 'If the email exists, a reset code has been sent.' });
      }

      await issueAndSendOtp({
        user,
        tokenType: 'passwordReset',
        sendFn: sendForgotEmail,
        limitMessage: 'Reset code limit reached. Try again later.',
        deliveryErrorMessage: 'Unable to deliver reset code. Please try again.',
      });

      await recordSecurityAudit({
        userId: user.id,
        actorId: user.id,
        eventType: 'PASSWORD_RESET_REQUESTED',
        req,
        auditRepo,
      });

      res.json({ ok: true, message: 'If the email exists, a reset code has been sent.' });
    })
  );

  // ===== Forgot password: Reset =====
  const resetPasswordSchema = z.object({
    email: z.string().trim().email().toLowerCase(),
    otp: z.string().length(6).regex(/^\d+$/),
    newPassword: z.string().min(6, 'Password must be at least 6 characters').max(100),
  });

  router.post(
    '/reset-password',
    passwordResetLimiter,
    validateBody(resetPasswordSchema),
    asyncHandler(async (req, res) => {
      const { email, otp, newPassword } = req.body;
      const user = await usersRepo.findByEmail(email);
      if (!user || !isAccountActive(user)) {
        throw new AppError({ statusCode: 401, code: 'INVALID_OTP', message: 'Invalid or expired reset code', expose: true });
      }

      const check = await otpVerify({ userId: user.id, tokenType: 'passwordReset', otp });
      if (!check.ok) {
        await recordSecurityAudit({
          userId: user.id,
          eventType: 'PASSWORD_RESET_COMPLETED',
          status: 'failure',
          req,
          metadata: { reason: check.reason },
          auditRepo,
        });
        const msg =
          check.reason === 'OTP_LOCKED'
            ? 'Too many failed attempts. Please request a new code.'
            : 'Invalid or expired reset code.';
        throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
      }

      const newPasswordHash = await bcrypt.hash(newPassword, 12);
      const nowIso = new Date().toISOString();
      await usersRepo.update(user.id, {
        password: newPasswordHash,
        refreshTokenHash: null,
        tokenVersion: Number(user.tokenVersion ?? 0) + 1,
        passwordChangedAt: nowIso,
      });

      await clearAccountLockout(email, user);
      await recordSecurityAudit({
        userId: user.id,
        actorId: user.id,
        eventType: 'PASSWORD_RESET_COMPLETED',
        req,
        auditRepo,
      });
      logEvent({ level: 'info', message: 'Password reset completed', extra: { userId: user.id } });

      res.json({
        ok: true,
        message: 'Password has been reset. Please login with your new password.',
      });
    })
  );

  // ===== Logout =====
  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      assertSafeCookieOrigin(req);
      let revokedUserId = null;
      const refreshToken = req.cookies?.refreshToken;
      if (refreshToken && process.env.JWT_REFRESH_SECRET) {
        try {
          const decoded = verifyJwtToken(refreshToken, process.env.JWT_REFRESH_SECRET);
          if (decoded?.type === 'refresh' && decoded?.userId) {
            revokedUserId = decoded.userId;
          }
        } catch {
          // Ignore expired/invalid refresh cookie during logout
        }
      }

      if (!revokedUserId) {
        const authHeader = req.headers.authorization;
        const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        if (accessToken && process.env.JWT_SECRET) {
          try {
            const decoded = verifyJwtToken(accessToken, process.env.JWT_SECRET);
            if (decoded?.type !== 'refresh') {
              revokedUserId = decoded?.userId || decoded?.id || null;
            }
          } catch {
            // Ignore expired/invalid access token during logout
          }
        }
      }

      if (revokedUserId) {
        const currentUser = await usersRepo.findById(revokedUserId).catch(() => null);
        await usersRepo
          .update(revokedUserId, {
            refreshTokenHash: null,
            tokenVersion: Number(currentUser?.tokenVersion ?? 0) + 1,
          })
          .catch(() => {});
      }

      clearAuthCookies(res);
      res.json({ ok: true });
    })
  );

  // ===== Refresh token (rotating with hash verification) =====
  router.post(
    '/refresh',
    refreshLimiter,
    asyncHandler(async (req, res) => {
      assertSafeCookieOrigin(req);
      const refreshToken = req.cookies?.refreshToken;
      if (!refreshToken) {
        throw new AppError({ statusCode: 401, code: 'NO_SESSION', message: 'No session found', expose: true });
      }

      const { refreshSecret } = getJwtSecrets();
      let decoded;
      try {
        decoded = verifyJwtToken(refreshToken, refreshSecret);
      } catch {
        clearAuthCookies(res);
        throw new AppError({ statusCode: 401, code: 'INVALID_SESSION', message: 'Session expired', expose: true });
      }

      if (decoded?.type !== 'refresh' || !decoded?.userId) {
        clearAuthCookies(res);
        throw new AppError({ statusCode: 401, code: 'INVALID_SESSION', message: 'Invalid session token', expose: true });
      }

      const user = await usersRepo.findById(decoded.userId);
      if (!user) {
        clearAuthCookies(res);
        throw new AppError({ statusCode: 401, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }

      if (Number(decoded.tokenVersion ?? 0) !== Number(user.tokenVersion ?? 0)) {
        clearAuthCookies(res);
        throw new AppError({ statusCode: 401, code: 'SESSION_REVOKED', message: 'Session has been revoked', expose: true });
      }

      if (!isAccountActive(user)) {
        await usersRepo.update(user.id, { refreshTokenHash: null });
        clearAuthCookies(res);
        throw new AppError({
          statusCode: 403,
          code: 'ACCOUNT_SUSPENDED',
          message: 'Your account is suspended or inactive. Contact support for assistance.',
          expose: true,
        });
      }

      const incomingHash = hashToken(refreshToken);
      if (!user.refreshTokenHash || user.refreshTokenHash !== incomingHash) {
        await usersRepo.update(user.id, { refreshTokenHash: null });
        clearAuthCookies(res);
        throw new AppError({ statusCode: 401, code: 'SESSION_REVOKED', message: 'Session has been revoked', expose: true });
      }

      const rememberMe = decoded.rememberMe !== false;
      const session = await issueSessionForUser(res, user, rememberMe, usersRepo);
      res.json({ ok: true, ...session });
    })
  );

  // ===== Get current user =====
  router.get(
    '/me',
    asyncHandler(async (req, res) => {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) {
        return res.json({ ok: true, user: null });
      }

      const { jwtSecret } = getJwtSecrets();
      const token = authHeader.slice(7).trim();
      let decoded;
      try {
        decoded = verifyJwtToken(token, jwtSecret);
        if (decoded?.type === 'refresh') {
          throw new Error('Refresh token cannot be used as access token');
        }
      } catch {
        return res.status(401).json({
          ok: false,
          user: null,
          error: { code: 'TOKEN_EXPIRED', message: 'Session token invalid or expired' },
        });
      }

      const user = await usersRepo.findById(decoded.userId || decoded.id);
      if (!user) {
        return res.status(401).json({
          ok: false,
          user: null,
          error: { code: 'USER_NOT_FOUND', message: 'User not found' },
        });
      }

      if (Number(decoded.tokenVersion ?? 0) !== Number(user.tokenVersion ?? 0)) {
        return res.status(401).json({
          ok: false,
          user: null,
          error: { code: 'SESSION_REVOKED', message: 'Session has been invalidated.' },
        });
      }

      if (!isAccountActive(user)) {
        return res.status(403).json({
          ok: false,
          user: null,
          error: { code: 'ACCOUNT_SUSPENDED', message: 'Your account is suspended or inactive.' },
        });
      }

      res.json({
        ok: true,
        user: getEffectiveUserResponse(user),
      });
    })
  );

  // ===== Update current user profile & preferences =====
  const updateProfileSchema = z.object({
    name: z.string().trim().min(1).max(100).optional(),
    phone: z.string().trim().max(30).optional(),
    bio: z.string().trim().max(500).optional(),
    location: z.string().trim().max(120).optional(),
    profession: z.string().trim().max(120).optional(),
    avatar: z
      .string()
      .trim()
      .max(1000)
      .refine((val) => /^https?:\/\//i.test(val), 'Avatar must be a valid HTTP/HTTPS URL')
      .nullable()
      .optional(),
    preferences: preferencesSchema.optional(),
  });

  router.put(
    '/profile',
    authMw,
    validateBody(updateProfileSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { name, phone, bio, location, profession, avatar, preferences } = req.body;

      const existing = await usersRepo.findById(userId);
      if (!existing) {
        throw new AppError({ statusCode: 404, code: 'USER_NOT_FOUND', message: 'User not found', expose: true });
      }

      const mergedPreferences = preferences
        ? { ...(existing.preferences || {}), ...preferences }
        : undefined;

      const updated = await usersRepo.update(userId, {
        name,
        phone,
        bio,
        location,
        profession,
        avatar,
        preferences: mergedPreferences,
      });

      logEvent({ level: 'info', message: 'User profile updated', extra: { userId } });

      res.json({
        ok: true,
        user: getEffectiveUserResponse(updated),
      });
    })
  );

  // ===== Change password =====
  const changePasswordSchema = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(6).max(100),
  });

  router.post(
    '/change-password',
    authMw,
    validateBody(changePasswordSchema),
    asyncHandler(async (req, res) => {
      const userId = req.user.id;
      const { currentPassword, newPassword } = req.body;

      const user = await usersRepo.findById(userId);
      if (!user || !user.password) {
        throw new AppError({
          statusCode: 400,
          code: 'NO_PASSWORD',
          message: 'Cannot change password for Google sign-in accounts',
          expose: true,
        });
      }

      const valid = await bcrypt.compare(currentPassword, user.password);
      if (!valid) {
        throw new AppError({
          statusCode: 401,
          code: 'INVALID_PASSWORD',
          message: 'Current password is incorrect',
          expose: true,
        });
      }

      const newPasswordHash = await bcrypt.hash(newPassword, 12);
      const nextTokenVersion = Number(user.tokenVersion ?? 0) + 1;
      const updatedUser = await usersRepo.update(userId, {
        password: newPasswordHash,
        refreshTokenHash: null,
        tokenVersion: nextTokenVersion,
        passwordChangedAt: new Date().toISOString(),
      });

      let rememberMe = true;
      const existingRefresh = req.cookies?.refreshToken;
      if (existingRefresh && process.env.JWT_REFRESH_SECRET) {
        try {
          const decodedRefresh = verifyJwtToken(existingRefresh, process.env.JWT_REFRESH_SECRET);
          rememberMe = decodedRefresh?.rememberMe !== false;
        } catch {
          // Default to rememberMe = true if existing cookie cannot be decoded
        }
      }

      const session = await issueSessionForUser(res, updatedUser || user, rememberMe, usersRepo);
      await recordSecurityAudit({
        userId,
        actorId: userId,
        eventType: 'PASSWORD_CHANGED',
        req,
        auditRepo,
      });
      logEvent({ level: 'info', message: 'Password changed', extra: { userId } });

      res.json({
        ok: true,
        message: 'Password changed successfully',
        ...session,
      });
    })
  );

  return router;
}

export default createAuthRouter();
