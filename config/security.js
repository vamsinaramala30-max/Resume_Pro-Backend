function isProductionEnv() {
  return process.env.NODE_ENV === 'production';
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
  ]
    .filter(Boolean)
    .join(',');

  const configured = raw
    .split(',')
    .map((s) => s.trim().replace(/\/$/, '').toLowerCase())
    .filter(Boolean);

  if (!isProd) {
    configured.push('http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:3000', 'http://127.0.0.1:3000');
  }

  return Array.from(new Set(configured));
}

export function isOriginAllowed(origin) {
  if (!origin) return true;
  if (!isProductionEnv()) return true;

  const normalized = String(origin).trim().replace(/\/$/, '').toLowerCase();
  const allowed = getCorsAllowedOrigins();
  if (allowed.includes(normalized)) return true;

  // Allow Vercel preview deployments if explicitly enabled or matching configured Vercel host
  if (process.env.ALLOW_VERCEL_PREVIEWS === 'true' && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalized)) {
    return true;
  }

  return false;
}
