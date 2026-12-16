import { Resend } from "resend";

export function isPlaceholderEmailKey(val) {
  if (!val) return true;
  const trimmed = String(val).trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith("re_12345") ||
    trimmed === "your_resend_api_key" ||
    trimmed === "re_your_resend_api_key" ||
    trimmed.includes("your_")
  );
}

export function getResendConfig() {
  const resendKey = process.env.RESEND_API_KEY ? String(process.env.RESEND_API_KEY).trim() : "";
  const configured = !isPlaceholderEmailKey(resendKey);
  return {
    resendKey,
    isConfigured: configured,
    client: configured ? new Resend(resendKey) : null,
  };
}

// Email provider using Resend (recommended) or Brevo
export function isEmailConfigured() {
  if (!isPlaceholderEmailKey(process.env.RESEND_API_KEY)) return true;
  if (!isPlaceholderEmailKey(process.env.BREVO_API_KEY)) return true;
  return false;
}

export function getEmailClient() {
  return getResendConfig().client;
}

// Get the default sender email
export function getSenderEmail() {
  // Use Resend's default sender or custom
  return process.env.EMAIL_FROM || "onboarding@resend.dev";
}