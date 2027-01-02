import dotenv from 'dotenv';
import { isEmailConfigured } from './email.js';
import { isRazorpayConfigured } from './razorpay.js';

// Load .env.local first (overrides .env in local development)
dotenv.config({ path: '.env.local' });
const result = dotenv.config({ path: '.env' });

if (result.error && process.env.NODE_ENV !== 'production') {
  console.warn('[env] No .env file found. Copy .env.example to .env to configure.');
}

export function getEnv(key, defaultValue) {
  return process.env[key] || defaultValue;
}

export function hasEnv(key) {
  return Boolean(process.env[key] && String(process.env[key]).trim());
}

function validateRequired() {
  const missing = [];
  if (!hasEnv('JWT_SECRET')) missing.push('JWT_SECRET');
  if (!hasEnv('JWT_REFRESH_SECRET')) missing.push('JWT_REFRESH_SECRET');
  if (!hasEnv('SUPABASE_URL')) missing.push('SUPABASE_URL');
  if (!hasEnv('SUPABASE_SERVICE_ROLE_KEY')) missing.push('SUPABASE_SERVICE_ROLE_KEY');

  if (missing.length > 0) {
    console.error(`[FATAL] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  if (process.env.NODE_ENV === 'production') {
    if ((process.env.JWT_SECRET || '').length < 32 || (process.env.JWT_REFRESH_SECRET || '').length < 32) {
      console.error('[FATAL] JWT_SECRET and JWT_REFRESH_SECRET must be at least 32 characters in production.');
      process.exit(1);
    }
    if (!hasEnv('ADMIN_JWT_SECRET') || (process.env.ADMIN_JWT_SECRET || '').length < 32) {
      console.error('[FATAL] ADMIN_JWT_SECRET must be set and at least 32 characters in production.');
      process.exit(1);
    }
    if (!hasEnv('ADMIN_MFA_ENCRYPTION_KEY') || !/^[0-9a-fA-F]{64}$/.test(String(process.env.ADMIN_MFA_ENCRYPTION_KEY).trim())) {
      console.error('[FATAL] ADMIN_MFA_ENCRYPTION_KEY must be a 64-character hex string in production.');
      process.exit(1);
    }
  }
  return missing;
}

function getConfiguredServices() {
  const services = {
    jwt: { configured: hasEnv('JWT_SECRET') && hasEnv('JWT_REFRESH_SECRET'), name: 'JWT' },
    supabase: {
      configured: hasEnv('SUPABASE_URL') && hasEnv('SUPABASE_SERVICE_ROLE_KEY'),
      name: 'Supabase',
      keys: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'].filter((k) => !hasEnv(k)),
    },
    email: {
      configured: isEmailConfigured(),
      name: 'Email',
      providers: isEmailConfigured() ? ['Resend'] : [],
    },
    razorpay: {
      configured: isRazorpayConfigured(),
      name: 'Razorpay',
      keys: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'].filter((k) => !hasEnv(k)),
    },
    ai: { configured: hasEnv('OPENAI_API_KEY'), name: 'AI (OpenAI)' },
    googleOAuth: { configured: hasEnv('GOOGLE_CLIENT_ID'), name: 'Google OAuth' },
  };
  return services;
}

export function printConfigStatus() {
  const missingRequired = validateRequired();
  const services = getConfiguredServices();
  console.log('Server Configuration Status');
  console.log(`- JWT: ${services.jwt.configured ? 'Configured' : 'Missing'}`);
  console.log(`- Supabase: ${services.supabase.configured ? 'Configured' : 'Disabled'}`);
  console.log(`- Email: ${services.email.configured ? `Configured (${services.email.providers.join(', ')})` : 'Disabled'}`);
  console.log(`- Razorpay: ${services.razorpay.configured ? 'Configured' : 'Disabled'}`);
  console.log(`- AI (OpenAI): ${services.ai.configured ? 'Configured' : 'Disabled'}`);
  console.log(`- Google OAuth: ${services.googleOAuth.configured ? 'Configured' : 'Disabled'}`);
  return { missingRequired, services };
}

export { validateRequired, getConfiguredServices };
