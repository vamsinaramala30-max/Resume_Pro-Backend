import bcrypt from "bcryptjs";
import crypto from "crypto";
import supabaseAdmin from "../config/supabase.js";

const OTP_TABLES = {
  emailVerification: "email_verification_tokens",
  emailLogin: "email_verification_tokens",
  passwordReset: "password_reset_tokens",
};

function isPurposeScopedTable(tokenType) {
  return otpTokenTable(tokenType) === "email_verification_tokens";
}

function applyPurposeFilter(query, tokenType) {
  if (!isPurposeScopedTable(tokenType)) return query;
  return typeof query?.eq === "function" ? query.eq("purpose", tokenType) : query;
}

function purposeScopedOtp(otp, tokenType) {
  const raw = String(otp ?? "");
  if (tokenType === "emailLogin") {
    return `emailLogin:${raw}`;
  }
  return raw;
}

function rpcTokenTypeFor(tokenType) {
  otpTokenTable(tokenType);
  return tokenType;
}

export function isSupabaseReady() {
  return !!supabaseAdmin;
}

export function generateOtp6() {
  const otp = crypto.randomInt(0, 1000000).toString().padStart(6, "0");
  return otp;
}

export async function hashOtp(otp, tokenType = "emailVerification") {
  return bcrypt.hash(purposeScopedOtp(otp, tokenType), 12);
}

export async function verifyOtpAgainstHash(otp, otpHash, tokenType = "emailVerification") {
  if (!otpHash) return false;
  return bcrypt.compare(purposeScopedOtp(otp, tokenType), otpHash);
}

function otpTokenTable(tokenType) {
  const table = OTP_TABLES[tokenType];
  if (!table) throw new Error(`Invalid tokenType: ${tokenType}`);
  return table;
}

export async function invalidatePreviousOtps({ userId, tokenType, client = supabaseAdmin }) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);
  // Invalidate all prior unused tokens for this user and token type so only the latest code works.
  let query = client
    .from(table)
    .update({ used: true })
    .eq("user_id", userId);
  query = applyPurposeFilter(query, tokenType);
  const { error } = await query.eq("used", false);

  if (error) {
    throw new Error(`Failed to invalidate previous OTP tokens: ${error.message}`);
  }
}

export async function createOtpToken({
  userId,
  tokenType,
  otp,
  otpHash,
  expiresAt,
  resendCount = 0,
  client = supabaseAdmin,
}) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);

  let effectiveHash;
  if (otp !== undefined && otp !== null) {
    effectiveHash = await hashOtp(otp, tokenType);
  } else if (tokenType === "emailLogin") {
    throw new Error("createOtpToken requires raw otp for purpose-scoped hashing when tokenType is emailLogin");
  } else {
    effectiveHash = otpHash;
  }

  if (!effectiveHash) {
    throw new Error("createOtpToken requires otp or otpHash");
  }

  const payload = {
    user_id: userId,
    otp_hash: effectiveHash,
    expires_at: expiresAt,
    attempts: 0,
    used: false,
    resend_count: resendCount,
  };
  if (isPurposeScopedTable(tokenType)) {
    payload.purpose = tokenType;
  }

  const { data, error } = await client
    .from(table)
    .insert(payload)
    .select()
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to create OTP token: ${error.message}`);
  }

  if (!data) throw new Error("Failed to create OTP token");
  return data;
}

export async function getActiveTokenRow({ userId, tokenType, client = supabaseAdmin }) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);
  const nowIso = new Date().toISOString();
  let query = client
    .from(table)
    .select("id, otp_hash, expires_at, attempts, used, resend_count")
    .eq("user_id", userId);
  query = applyPurposeFilter(query, tokenType);
  const { data, error } = await query
    .eq("used", false)
    .gt("expires_at", nowIso)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to fetch OTP token: ${error.message}`);
  }

  return data;
}

export async function markOtpUsed({ userId, tokenType, tokenId, client = supabaseAdmin }) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);
  const nowIso = new Date().toISOString();
  let query = client
    .from(table)
    .update({ used: true })
    .eq("user_id", userId);
  query = applyPurposeFilter(query, tokenType);
  query = query
    .eq("used", false)
    .gt("expires_at", nowIso);

  if (tokenId) {
    query = query.eq("id", tokenId);
  }

  const { data, error } = await query.select("id");

  if (error) {
    throw new Error(`Failed to mark OTP used: ${error.message}`);
  }

  return Array.isArray(data) && data.length > 0;
}

export async function deleteOtpTokenById({ tokenType, tokenId, client = supabaseAdmin }) {
  if (!client || !tokenId) return;
  const table = otpTokenTable(tokenType);
  let query = client.from(table).delete().eq("id", tokenId);
  query = applyPurposeFilter(query, tokenType);
  await query;
}

export async function incrementOtpAttempts({
  userId,
  tokenType,
  tokenId = null,
  maxAttempts = 5,
  client = supabaseAdmin,
}) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);
  let targetId = tokenId;
  let currentAttempts = null;

  if (!targetId) {
    const nowIso = new Date().toISOString();
    let fetchQuery = client
      .from(table)
      .select("id, attempts")
      .eq("user_id", userId);
    fetchQuery = applyPurposeFilter(fetchQuery, tokenType);
    const { data: token, error: fetchErr } = await fetchQuery
      .eq("used", false)
      .gt("expires_at", nowIso)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (fetchErr) throw new Error(`Failed to fetch OTP token for attempts increment: ${fetchErr.message}`);
    if (!token) return null;
    targetId = token.id;
    currentAttempts = token.attempts || 0;
  }

  if (typeof client.rpc === "function") {
    const { data: rpcData, error: rpcErr } = await client.rpc("increment_otp_attempt_atomic", {
      p_token_type: rpcTokenTypeFor(tokenType),
      p_token_id: targetId,
      p_max_attempts: maxAttempts,
    });
    if (!rpcErr && rpcData) {
      const row = Array.isArray(rpcData) ? rpcData[0] : rpcData;
      return {
        id: targetId,
        attempts: Number(row?.attempts ?? maxAttempts),
        locked: Boolean(row?.locked),
      };
    }
  }

  // Optimistic compare-and-swap fallback when RPC is unavailable
  if (currentAttempts === null) {
    let readQuery = client
      .from(table)
      .select(isPurposeScopedTable(tokenType) ? "attempts, purpose" : "attempts")
      .eq("id", targetId);
    readQuery = applyPurposeFilter(readQuery, tokenType);
    const { data: existingRow, error: readErr } = await readQuery.maybeSingle();
    if (readErr) {
      throw new Error(`Failed to read OTP attempts: ${readErr.message}`);
    }
    if (!existingRow) return null;
    if (isPurposeScopedTable(tokenType) && existingRow.purpose && existingRow.purpose !== tokenType) {
      return null;
    }
    currentAttempts = Number(existingRow.attempts || 0);
  }
  const baseAttempts = currentAttempts;
  if (baseAttempts >= maxAttempts) {
    return { id: targetId, attempts: baseAttempts, locked: true };
  }
  let updQuery = client
    .from(table)
    .update({ attempts: baseAttempts + 1 })
    .eq("id", targetId);
  updQuery = applyPurposeFilter(updQuery, tokenType);
  const { data: updated, error: updErr } = await updQuery
    .eq("used", false)
    .eq("attempts", baseAttempts)
    .lt("attempts", maxAttempts)
    .select("id, attempts")
    .maybeSingle();

  if (updErr) {
    throw new Error(`Failed to increment OTP attempts: ${updErr.message}`);
  }
  if (!updated) {
    return { id: targetId, attempts: maxAttempts, locked: true };
  }
  return { id: updated.id, attempts: updated.attempts, locked: updated.attempts >= maxAttempts };
}

export async function verifyOtpToken({
  userId,
  tokenType,
  otp,
  maxAttempts = 5,
  client = supabaseAdmin,
}) {
  const token = await getActiveTokenRow({ userId, tokenType, client });
  if (!token) {
    return { ok: false, reason: "OTP_EXPIRED_OR_INVALID" };
  }

  if ((token.attempts || 0) >= maxAttempts) {
    return { ok: false, reason: "OTP_LOCKED" };
  }

  const valid = await verifyOtpAgainstHash(otp, token.otp_hash, tokenType);
  if (!valid) {
    const inc = await incrementOtpAttempts({ userId, tokenType, tokenId: token.id, maxAttempts, client });
    if (inc?.locked) {
      return { ok: false, reason: "OTP_LOCKED" };
    }
    return { ok: false, reason: "INVALID_OTP" };
  }

  // OTP valid: claim atomically to prevent concurrent replay
  const claimed = await markOtpUsed({ userId, tokenType, tokenId: token.id, client });
  if (!claimed) {
    return { ok: false, reason: "OTP_EXPIRED_OR_INVALID" };
  }
  return { ok: true };
}

export async function createOrReplaceOtpToken({
  userId,
  tokenType,
  otp,
  otpHash,
  expiresAt,
  cooldownMinutes = 1,
  maxResendAttempts = 5,
  client = supabaseAdmin,
}) {
  if (!client) throw new Error("Supabase is not configured for OTP storage");

  const table = otpTokenTable(tokenType);

  if (tokenType === "emailLogin" && (otp === undefined || otp === null)) {
    throw new Error("createOrReplaceOtpToken requires raw otp for purpose-scoped hashing when tokenType is emailLogin");
  }

  const now = new Date();
  const cooldownAgo = new Date(now.getTime() - cooldownMinutes * 60 * 1000).toISOString();
  const windowAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();

  let latestQuery = client
    .from(table)
    .select("id, created_at, expires_at, used, resend_count")
    .eq("user_id", userId);
  latestQuery = applyPurposeFilter(latestQuery, tokenType);
  const { data: latest, error: latestErr } = await latestQuery
    .gte("created_at", windowAgo)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (latestErr) {
    throw new Error(`Failed to fetch latest OTP token for resend rules: ${latestErr.message}`);
  }

  if (latest && !latest.used && new Date(latest.created_at) > new Date(cooldownAgo) && new Date(latest.expires_at) > now) {
    const remainingSec = Math.max(0, Math.ceil((new Date(latest.created_at).getTime() + cooldownMinutes * 60 * 1000 - now.getTime()) / 1000));
    return { ok: false, reason: "COOLDOWN", remainingSeconds: remainingSec };
  }

  const nextResendCount = latest ? (latest.resend_count || 0) + 1 : 0;
  if (latest && nextResendCount > maxResendAttempts) {
    return { ok: false, reason: "RESEND_LIMIT" };
  }

  let invQuery = client
    .from(table)
    .update({ used: true })
    .eq("user_id", userId);
  invQuery = applyPurposeFilter(invQuery, tokenType);
  const { error: invErr } = await invQuery.eq("used", false);

  if (invErr) {
    throw new Error(`Failed to invalidate previous OTP token: ${invErr.message}`);
  }

  const row = await createOtpToken({
    userId,
    tokenType,
    otp,
    otpHash,
    expiresAt,
    resendCount: nextResendCount,
    client,
  });
  return { ok: true, row };
}
