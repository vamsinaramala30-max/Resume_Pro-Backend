function isProductionEnv() {
  return process.env.NODE_ENV === 'production';
}

export function normalizeOrigin(rawOrigin) {
  if (!rawOrigin) return '';
  let cleaned = String(rawOrigin).trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!cleaned) return '';
  if (!/^https?:\/\//i.test(cleaned)) {
    const isLocalHost = /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(cleaned);
    cleaned = `${isLocalHost ? 'http' : 'https'}://${cleaned}`;
  }
  try {
    const parsed = new URL(cleaned);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getCookieOptions() {
  const isProd = isProductionEnv();
  const sameSite = (
    process.env.COOKIE_SAME_SITE || (isProd ? 'none' : 'lax')
  ).toLowerCase();

  const secure =
    process.env.COOKIE_SECURE === 'true' ||
    (isProd && process.env.COOKIE_SECURE !== 'false') ||
    sameSite === 'none';

  return {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
    domain: process.env.COOKIE_DOMAIN || undefined,
  };
}

export function getCorsAllowedOrigins() {
  const isProd = isProductionEnv();
  const raw = [
    process.env.ALLOWED_ORIGINS,
    process.env.FRONTEND_URLS,
    process.env.FRONTEND_URL,
    process.env.RENDER_EXTERNAL_URL,
  ]
    .filter(Boolean)
    .join(',');

  const configured = raw
    .split(/[\s,]+/)
    .map(normalizeOrigin)
    .filter(Boolean);

  if (!isProd) {
    configured.push('http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:3000', 'http://127.0.0.1:3000');
  }

  return Array.from(new Set(configured));
}

export function isOriginAllowed(origin) {
  if (!origin) return true;
  if (!isProductionEnv()) return true;

  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;

  const allowed = getCorsAllowedOrigins();
  if (allowed.includes(normalized)) return true;

  // Automatically allow Vercel preview/branch deployments belonging to a configured *.vercel.app project slug
  for (const allowedOrigin of allowed) {
    const match = allowedOrigin.match(/^https:\/\/([a-z0-9-]+)\.vercel\.app$/i);
    if (match) {
      const projectSlug = escapeRegExp(match[1]);
      const previewRe = new RegExp(`^https:\\/\\/${projectSlug}-[a-z0-9-]+\\.vercel\\.app$`, 'i');
      if (previewRe.test(normalized)) return true;
    }
  }

  // Allow any Vercel preview deployment only when explicitly opted-in
  if (process.env.ALLOW_VERCEL_PREVIEWS === 'true' && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalized)) {
    return true;
  }

  return false;
}
