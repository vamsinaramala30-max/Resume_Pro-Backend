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
  return (
    !isPlaceholderSecret(process.env.RAZORPAY_KEY_ID) &&
    !isPlaceholderSecret(process.env.RAZORPAY_KEY_SECRET)
  );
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


