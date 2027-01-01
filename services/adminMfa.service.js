import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const BACKUP_CODE_COUNT = 8;

function getMfaEncryptionKey() {
  const raw = process.env.ADMIN_MFA_ENCRYPTION_KEY;
  if (!raw) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('ADMIN_MFA_ENCRYPTION_KEY must be configured in production');
    }
    // Development/test fallback derived from JWT_SECRET or deterministic dev key (never used in production)
    const fallbackSeed = process.env.JWT_SECRET || 'dev-only-admin-mfa-key-do-not-use-in-prod';
    return crypto.createHash('sha256').update(fallbackSeed).digest();
  }
  if (/^[0-9a-f]{64}$/i.test(raw.trim())) {
    return Buffer.from(raw.trim(), 'hex');
  }
  return crypto.createHash('sha256').update(raw.trim()).digest();
}

function getAdminSessionSecret() {
  if (process.env.NODE_ENV === 'production') {
    const prodSecret = process.env.ADMIN_JWT_SECRET;
    if (!prodSecret) {
      throw new Error('ADMIN_JWT_SECRET must be configured separately from JWT_SECRET in production');
    }
    return prodSecret;
  }
  const secret = process.env.ADMIN_JWT_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('ADMIN_JWT_SECRET or JWT_SECRET is not configured');
  }
  return secret;
}

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str) {
  const cleaned = String(str || '')
    .toUpperCase()
    .replace(/=+$/g, '')
    .replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function buildOtpAuthUri({ secret, email, issuer = 'Resume PRO Admin' }) {
  const label = encodeURIComponent(`${issuer}:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function computeTotpCode(secretBase32, counter) {
  const key = base32Decode(secretBase32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const otp = binary % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpCode(secretBase32, code, { nowMs = Date.now(), windowSteps = 1 } = {}) {
  const normalized = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized) || !secretBase32) return false;

  const currentCounter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const expected = computeTotpCode(secretBase32, currentCounter + offset);
    const a = Buffer.from(normalized, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }
  return false;
}

export function encryptTotpSecret(plaintextSecret) {
  const key = getMfaEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintextSecret), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptTotpSecret(payload) {
  if (!payload || typeof payload !== 'string') {
    throw new Error('Encrypted TOTP secret is missing');
  }
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted TOTP secret format');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const key = getMfaEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

export function generateBackupCodes(count = BACKUP_CODE_COUNT) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const plaintextCodes = [];
  const hashedCodes = [];

  for (let i = 0; i < count; i += 1) {
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let j = 0; j < 8; j += 1) {
      raw += chars[bytes[j] % chars.length];
    }
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    plaintextCodes.push(formatted);
    hashedCodes.push(hashBackupCode(formatted));
  }

  return { plaintextCodes, hashedCodes };
}

export function hashBackupCode(code) {
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(normalized, salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyAndConsumeBackupCode(inputCode, storedHashes = []) {
  const normalized = String(inputCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 6 || !Array.isArray(storedHashes) || storedHashes.length === 0) {
    return { valid: false, remainingHashes: storedHashes || [] };
  }

  let matchedIndex = -1;
  for (let i = 0; i < storedHashes.length; i += 1) {
    const entry = storedHashes[i];
    if (typeof entry !== 'string' || !entry.startsWith('scrypt:')) continue;
    const [, salt, expectedHex] = entry.split(':');
    if (!salt || !expectedHex) continue;
    const derivedBuf = crypto.scryptSync(normalized, salt, 32);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derivedBuf.length === expectedBuf.length && crypto.timingSafeEqual(derivedBuf, expectedBuf)) {
      matchedIndex = i;
      break;
    }
  }

  if (matchedIndex === -1) {
    return { valid: false, remainingHashes: storedHashes };
  }

  const remainingHashes = storedHashes.filter((_, idx) => idx !== matchedIndex);
  return { valid: true, remainingHashes };
}

export function createAdminSessionToken({ userId, roleSlug, adminTokenVersion = 0, mfaVerified = true }) {
  const secret = getAdminSessionSecret();
  return jwt.sign(
    {
      userId,
      roleSlug,
      adminTokenVersion: Number(adminTokenVersion || 0),
      mfaVerified: Boolean(mfaVerified),
      type: 'admin_session',
    },
    secret,
    {
      algorithm: 'HS256',
      expiresIn: process.env.ADMIN_SESSION_TTL || '30m',
      issuer: process.env.JWT_ISSUER || 'resume-pro-api',
      audience: 'resume-pro-admin',
    }
  );
}

export function verifyAdminSessionToken(token) {
  const secret = getAdminSessionSecret();
  const decoded = jwt.verify(token, secret, {
    algorithms: ['HS256'],
    issuer: process.env.JWT_ISSUER || 'resume-pro-api',
    audience: 'resume-pro-admin',
  });
  if (!decoded || decoded.type !== 'admin_session') {
    throw new Error('Invalid admin session token type');
  }
  return decoded;
}
