import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getCookieOptions } from '../config/security.js';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not configured`);
  return v;
}

export const cookieOptions = getCookieOptions();

export async function hashString(str) {
  const salt = await bcrypt.genSalt(12);
  return bcrypt.hash(str, salt);
}

export function createTokens(userId, email, role = 'user', jwtSecretArg, refreshSecretArg, rememberMe = true) {
  const jwtSecret = jwtSecretArg || requireEnv('JWT_SECRET');
  const refreshSecret = refreshSecretArg || requireEnv('JWT_REFRESH_SECRET');

  const accessToken = jwt.sign(
    { userId, email, role, type: 'access' },
    jwtSecret,
    { expiresIn: process.env.JWT_ACCESS_TTL || '15m' }
  );

  const refreshExpiresIn = process.env.JWT_REFRESH_TTL || (rememberMe ? '30d' : '7d');
  const refreshToken = jwt.sign(
    { userId, email, role, type: 'refresh', rememberMe: Boolean(rememberMe), jti: crypto.randomUUID() },
    refreshSecret,
    { expiresIn: refreshExpiresIn }
  );

  return { accessToken, refreshToken };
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
