import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getCookieOptions } from '../config/security.js';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not configured`);
  return v;
}

export const JWT_ISSUER = process.env.JWT_ISSUER || 'resume-pro-api';
export const JWT_AUDIENCE = process.env.JWT_AUDIENCE || 'resume-pro-client';

export const cookieOptions = getCookieOptions();

export async function hashString(str) {
  const salt = await bcrypt.genSalt(12);
  return bcrypt.hash(str, salt);
}

export function createTokens(
  userId,
  email,
  role = 'user',
  jwtSecretArg,
  refreshSecretArg,
  rememberMe = true,
  tokenVersion = 0
) {
  const jwtSecret = jwtSecretArg || requireEnv('JWT_SECRET');
  const refreshSecret = refreshSecretArg || requireEnv('JWT_REFRESH_SECRET');
  const safeVersion = Number.isFinite(Number(tokenVersion)) ? Number(tokenVersion) : 0;

  const accessToken = jwt.sign(
    { userId, email, role, type: 'access', tokenVersion: safeVersion },
    jwtSecret,
    {
      algorithm: 'HS256',
      expiresIn: process.env.JWT_ACCESS_TTL || '15m',
      issuer: process.env.JWT_ISSUER || JWT_ISSUER,
      audience: process.env.JWT_AUDIENCE || JWT_AUDIENCE,
    }
  );

  const refreshExpiresIn = process.env.JWT_REFRESH_TTL || (rememberMe ? '30d' : '7d');
  const refreshToken = jwt.sign(
    {
      userId,
      email,
      role,
      type: 'refresh',
      rememberMe: Boolean(rememberMe),
      tokenVersion: safeVersion,
      jti: crypto.randomUUID(),
    },
    refreshSecret,
    {
      algorithm: 'HS256',
      expiresIn: refreshExpiresIn,
      issuer: process.env.JWT_ISSUER || JWT_ISSUER,
      audience: process.env.JWT_AUDIENCE || JWT_AUDIENCE,
    }
  );

  return { accessToken, refreshToken };
}

export function verifyJwtToken(token, secret, { strictClaims = process.env.NODE_ENV === 'production' || process.env.JWT_STRICT_CLAIMS === 'true' } = {}) {
  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });
  const expectedIss = process.env.JWT_ISSUER || JWT_ISSUER;
  const expectedAud = process.env.JWT_AUDIENCE || JWT_AUDIENCE;

  if (strictClaims || decoded?.iss !== undefined) {
    if (decoded?.iss !== expectedIss) {
      throw new Error('Invalid token issuer');
    }
  }
  if (strictClaims || decoded?.aud !== undefined) {
    if (decoded?.aud !== expectedAud) {
      throw new Error('Invalid token audience');
    }
  }
  return decoded;
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function setRefreshCookie(res, refreshToken, rememberMe = true) {
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
  res.cookie('refreshToken', refreshToken, {
    ...getCookieOptions(),
    maxAge,
  });
}

export function clearAuthCookies(res) {
  res.clearCookie('refreshToken', getCookieOptions());
}
