import '../config/env.js';
import supabaseAdmin, { initSupabase, isSupabaseConfigured } from '../config/supabase.js';

async function main() {
  const rawUrl = process.env.SUPABASE_URL || '';
  if (!rawUrl || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('[resume_pro_dev] Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Resume_Pro-Backend/.env');
    process.exit(1);
  }

  let hostname = 'invalid-url';
  try {
    hostname = new URL(rawUrl).hostname;
  } catch {
    console.error('[resume_pro_dev] SUPABASE_URL is not a valid URL');
    process.exit(1);
  }

  console.log(`[resume_pro_dev] Target Supabase host: ${hostname}`);
  const ok = await initSupabase();
  console.log(`[resume_pro_dev] Connectivity OK: ${ok && isSupabaseConfigured()}`);

  if (!ok) process.exit(1);

  const { error: histErr } = await supabaseAdmin
    .from('app_migration_history')
    .select('version', { count: 'exact', head: true });
  console.log(
    `[resume_pro_dev] app_migration_history table: ${histErr ? 'not yet created' : 'present'}`
  );
}

main().catch((err) => {
  console.error('[resume_pro_dev] Check failed:', err.message);
  process.exit(1);
});
