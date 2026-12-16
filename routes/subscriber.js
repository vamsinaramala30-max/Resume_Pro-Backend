import express from "express";
import { z } from "zod";
import asyncHandler from "../middleware/asyncHandler.js";
import { validateBody } from "../middleware/validate.js";
import { subscriberLimiter } from "../middleware/rateLimiters.js";
import { subscribers } from "../lib/db.js";
import { sendSubscriptionConfirmationEmail } from "../email/index.js";

const router = express.Router();

const subscribeSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  name: z.string().trim().max(100).optional(),
});

// Subscribe - public endpoint
router.post(
  "/subscribe",
  subscriberLimiter,
  validateBody(subscribeSchema),
  asyncHandler(async (req, res) => {
    const { email, name } = req.body;

    // Check if already subscribed
    const existing = await subscribers.findOne({ email: email.toLowerCase() });
    if (existing) {
      if (existing.status === "active") {
        return res.status(409).json({
          ok: false,
          error: { code: "ALREADY_SUBSCRIBED", message: "Email already subscribed" },
        });
      }
      // Reactivate unsubscribed/bounced
      await subscribers.update(email, { status: "active", name: name || "" });
      return res.json({ ok: true, message: "Subscription reactivated" });
    }

    // Create new subscriber
    await subscribers.create({
      email: email.toLowerCase(),
      name: name || "",
      status: "active",
      source: "footer",
    });

    // Send confirmation email (best-effort)
    try {
      await sendSubscriptionConfirmationEmail({ toEmail: email, name: name || "" });
    } catch (e) {
      console.error("Failed to send subscription confirmation:", e.message);
    }

    return res.json({ ok: true, message: "Subscribed successfully" });
  })
);

// Unsubscribe
router.post(
  "/unsubscribe",
  subscriberLimiter,
  validateBody(subscribeSchema),
  asyncHandler(async (req, res) => {
    const { email } = req.body;

    const existing = await subscribers.findOne({ email: email.toLowerCase() });
    if (!existing) {
      return res.json({ ok: true, message: "Unsubscribed" });
    }

    await subscribers.update(email, { status: "unsubscribed" });

    return res.json({ ok: true, message: "Unsubscribed" });
  })
);

export default router;