import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

let supabaseHealthy = false;

const supabaseAdmin =
  supabaseUrl && supabaseServiceKey
    ? createClient(supabaseUrl, supabaseServiceKey, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      })
    : null;

export function isSupabaseConfigured() {
  return supabaseHealthy && Boolean(supabaseAdmin);
}

export function getAvatarBucket() {
  return process.env.SUPABASE_AVATAR_BUCKET || 'avatars';
}

export function getDocumentsBucket() {
  return String(process.env.SUPABASE_DOCUMENTS_BUCKET || '').trim() || 'career-documents';
}

export async function initSupabase() {
  if (!supabaseAdmin) {
    console.error('[Supabase] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing.');
    return false;
  }

  try {
    const { error } = await supabaseAdmin.from('users').select('id').limit(1).maybeSingle();
    if (error) {
      if (error.message?.includes('relation') || error.code === 'PGRST116') {
        supabaseHealthy = true;
        console.warn('[Supabase] Connected, but expected tables were not found. Run SQL migrations.');
        return true;
      }
      console.error('[Supabase] Connection failed:', error.message);
      supabaseHealthy = false;
      return false;
    }

    supabaseHealthy = true;
    console.log('[Supabase] Connected successfully');
    return true;
  } catch (err) {
    console.error('[Supabase] Init error:', err.message);
    supabaseHealthy = false;
    return false;
  }
}

initSupabase().catch(console.error);

export default supabaseAdmin;
