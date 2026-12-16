import express from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';

import { users } from '../lib/db.js';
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
} from '../services/authTokens.js';
import {
  generateOtp6,
  hashOtp,
  createOrReplaceOtpToken,
  verifyOtpToken,
  deleteOtpTokenById,
} from '../services/otpTokens.service.js';
import logEvent from '../shared/logging/logger.js';
import { getEffectiveUserResponse, isAccountActive, normalizeRole } from '../utils/premium.js';

export function createAuthRouter(deps = {}) {
  const usersRepo = deps.users || users;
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

// Account lockout store for password login protection
const accountLockoutStore = new Map();
const LOCKOUT_DURATION = Number(process.env.LOCKOUT_DURATION_MS || 15 * 60 * 1000);
const MAX_FAILED_ATTEMPTS = Number(process.env.MAX_FAILED_ATTEMPTS || 5);

function checkAccountLockout(email) {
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

function recordFailedAttempt(email) {
  const existing = accountLockoutStore.get(email) || { failedAttempts: 0, lockedUntil: 0 };
  const newFailedAttempts = existing.failedAttempts + 1;
  const lockedUntil = newFailedAttempts >= MAX_FAILED_ATTEMPTS ? Date.now() + LOCKOUT_DURATION : 0;
  accountLockoutStore.set(email, { failedAttempts: newFailedAttempts, lockedUntil });
  return { failedAttempts: newFailedAttempts, locked: newFailedAttempts >= MAX_FAILED_ATTEMPTS };
}

function clearAccountLockout(email) {
  accountLockoutStore.delete(email);
}

setInterval(() => {
  const now = Date.now();
  for (const [email, lockout] of accountLockoutStore.entries()) {
    if (lockout.lockedUntil > 0 && now > lockout.lockedUntil) accountLockoutStore.delete(email);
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
  otpCreateOrReplace,
  otpDeleteById,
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
      message: tokenRes.reason === 'COOLDOWN'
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

async function issueSessionForUser(res, user, rememberMe = true, usersRepo = users) {
  assertAccountActive(user);
  const { jwtSecret, refreshSecret } = getJwtSecrets();
  const role = normalizeRole(user.role);
  const { accessToken, refreshToken } = createTokens(user.id, user.email, role, jwtSecret, refreshSecret, rememberMe);

  const updated = await usersRepo.update(user.id, {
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
    const { name, email, password, rememberMe = true } = req.body;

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
        isVerified: true,
        emailVerified: true,
        role: 'user',
        plan: 'FREE',
        subscriptionStatus: 'inactive',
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

    logEvent({ level: 'info', message: 'New user registered', extra: { userId: user.id } });
    const session = await issueSessionForUser(res, user, rememberMe, usersRepo);

    res.status(201).json({
      ok: true,
      needsVerification: false,
      ...session,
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

    const lockout = checkAccountLockout(email);
    if (lockout.locked) {
      throw new AppError({
        statusCode: 429,
        code: 'ACCOUNT_LOCKED',
        message: 'Too many failed attempts. Account temporarily locked for 15 minutes.',
        expose: true,
      });
    }

    const user = await usersRepo.findByEmail(email);
    if (!user || !user.password) {
      recordFailedAttempt(email);
      throw new AppError({
        statusCode: 401,
        code: 'INVALID_CREDENTIALS',
        message: user && !user.password
          ? 'This account uses Google or OTP sign-in. Please sign in with Google or an email code.'
          : 'Invalid email or password',
        expose: true,
      });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      const lockoutResult = recordFailedAttempt(email);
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

    clearAccountLockout(email);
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

    if (!payload?.email || !payload.email_verified) {
      throw new AppError({
        statusCode: 401,
        code: 'UNVERIFIED_GOOGLE_EMAIL',
        message: 'A verified Google email address is required.',
        expose: true,
      });
    }

    const email = payload.email.trim().toLowerCase();
    const googleId = payload.sub;
    const name = payload.name || email.split('@')[0];
    const avatar = payload.picture || null;

    let user = (await usersRepo.findByGoogleId(googleId)) || (await usersRepo.findByEmail(email));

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
        subscriptionStatus: 'inactive',
      });
    } else {
      assertAccountActive(user);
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
      }
      user = await usersRepo.update(user.id, updates);
    }

    clearAccountLockout(email);
    const session = await issueSessionForUser(res, user, req.body.rememberMe !== false, usersRepo);
    logEvent({ level: 'info', message: 'User authenticated via Google', extra: { userId: user.id } });

    res.json({ ok: true, ...session });
  })
);

// ===== Email Verification OTP (explicitly supported) =====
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
    if (!user) {
      throw new AppError({ statusCode: 401, code: 'INVALID_OTP', message: 'Invalid verification code', expose: true });
    }
    assertAccountActive(user);
    if (user.emailVerified) {
      return res.json({ ok: true, message: 'Email already verified' });
    }

    const check = await otpVerify({ userId: user.id, tokenType: 'emailVerification', otp });
    if (!check.ok) {
      const msg =
        check.reason === 'OTP_LOCKED'
          ? 'Too many failed attempts. Please request a new code.'
          : 'Invalid or expired verification code.';
      throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
    }

    await usersRepo.update(user.id, { emailVerified: true, isVerified: true });
    res.json({ ok: true, message: 'Email verified successfully' });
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
      otpCreateOrReplace,
      otpDeleteById,
      limitMessage: 'Resend limit reached. Try again later.',
      deliveryErrorMessage: 'Unable to deliver verification code. Check email configuration.',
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
      otpCreateOrReplace,
      otpDeleteById,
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
    if (!user) {
      throw new AppError({ statusCode: 401, code: 'INVALID_OTP', message: 'Invalid or expired verification code', expose: true });
    }

    assertAccountActive(user);

    const check = await otpVerify({ userId: user.id, tokenType: 'emailVerification', otp });
    if (!check.ok) {
      const msg =
        check.reason === 'OTP_LOCKED'
          ? 'Too many failed attempts. Please request a new code.'
          : 'Invalid or expired verification code.';
      throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
    }

    clearAccountLockout(email);
    const updatedUser = await usersRepo.update(user.id, { emailVerified: true, isVerified: true });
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
      otpCreateOrReplace,
      otpDeleteById,
      limitMessage: 'Reset code limit reached. Try again later.',
      deliveryErrorMessage: 'Unable to deliver reset code. Please try again.',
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
    if (!user) {
      throw new AppError({ statusCode: 401, code: 'INVALID_OTP', message: 'Invalid or expired reset code', expose: true });
    }

    assertAccountActive(user);

    const check = await otpVerify({ userId: user.id, tokenType: 'passwordReset', otp });
    if (!check.ok) {
      const msg =
        check.reason === 'OTP_LOCKED'
          ? 'Too many failed attempts. Please request a new code.'
          : 'Invalid or expired reset code.';
      throw new AppError({ statusCode: 401, code: check.reason, message: msg, expose: true });
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await usersRepo.update(user.id, {
      password: newPasswordHash,
      refreshTokenHash: null, // Invalidate active sessions
    });

    clearAccountLockout(email);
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
    let revokedUserId = null;
    const refreshToken = req.cookies?.refreshToken;
    if (refreshToken && process.env.JWT_REFRESH_SECRET) {
      try {
        const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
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
          const decoded = jwt.verify(accessToken, process.env.JWT_SECRET);
          if (decoded?.type !== 'refresh') {
            revokedUserId = decoded?.userId || decoded?.id || null;
          }
        } catch {
          // Ignore expired/invalid access token during logout
        }
      }
    }

    if (revokedUserId) {
      await usersRepo.update(revokedUserId, { refreshTokenHash: null }).catch(() => {});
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
    const refreshToken = req.cookies?.refreshToken;
    if (!refreshToken) {
      throw new AppError({ statusCode: 401, code: 'NO_SESSION', message: 'No session found', expose: true });
    }

    const { refreshSecret } = getJwtSecrets();
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, refreshSecret);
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
      // Possible token reuse or revoked session: force clear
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
      decoded = jwt.verify(token, jwtSecret);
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
  preferences: z.record(z.string(), z.unknown()).optional(),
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
    const updatedUser = await usersRepo.update(userId, {
      password: newPasswordHash,
      refreshTokenHash: null,
    });

    let rememberMe = true;
    const existingRefresh = req.cookies?.refreshToken;
    if (existingRefresh && process.env.JWT_REFRESH_SECRET) {
      try {
        const decodedRefresh = jwt.verify(existingRefresh, process.env.JWT_REFRESH_SECRET);
        rememberMe = decodedRefresh?.rememberMe !== false;
      } catch {
        // Default to rememberMe = true if existing cookie cannot be decoded
      }
    }

    const session = await issueSessionForUser(res, updatedUser || user, rememberMe, usersRepo);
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
