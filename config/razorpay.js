import Razorpay from "razorpay";

function isPlaceholderSecret(val) {
  if (!val) return true;
  const trimmed = String(val).trim();
  if (!trimmed) return true;
  return (
    trimmed.includes("your_") ||
    trimmed.includes("your-") ||
    trimmed.startsWith("rzp_test_your") ||
    trimmed.startsWith("rzp_live_your")
  );
}

// Razorpay is optional - payment features will be disabled if not configured.
export function isRazorpayConfigured() {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
  const mode = (process.env.RAZORPAY_MODE || 'test').trim().toLowerCase();

  if (
    process.env.PAYMENTS_ENABLED?.trim().toLowerCase() === 'false' ||
    isPlaceholderSecret(keyId) ||
    isPlaceholderSecret(keySecret)
  ) {
    return false;
  }

  if (mode === 'test') return keyId.startsWith('rzp_test_');
  if (mode === 'live') {
    return (
      keyId.startsWith('rzp_live_') &&
      process.env.RAZORPAY_LIVE_BILLING_APPROVED === 'true'
    );
  }
  return false;
}

export function getRazorpayClient() {
  if (!isRazorpayConfigured()) {
    return null;
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID.trim(),
    key_secret: process.env.RAZORPAY_KEY_SECRET.trim(),
  });
}

// Webhook secret is optional during development.
// Add `RAZORPAY_WEBHOOK_SECRET=` later from Razorpay Dashboard.
export function getRazorpayWebhookSecret() {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || "";
  return isPlaceholderSecret(secret) ? "" : secret.trim();
}


