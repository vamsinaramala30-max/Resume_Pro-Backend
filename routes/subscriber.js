import express from "express";
import crypto from "crypto";
import { z } from "zod";
import asyncHandler from "../middleware/asyncHandler.js";
import { validateBody } from "../middleware/validate.js";
import { subscriberLimiter } from "../middleware/rateLimiters.js";
import { subscribers, users } from "../lib/db.js";
import { sendSubscriptionConfirmationEmail } from "../email/index.js";
import { verifyJwtToken } from "../services/authTokens.js";
import { isAccountActive } from "../utils/premium.js";
import AppError from "../shared/errors/AppError.js";

const subscribeSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  name: z.string().trim().max(100).optional(),
});

const unsubscribeSchema = z.object({
  email: z.string().trim().email().toLowerCase(),
  token: z.string().trim().min(16).max(256).optional(),
});

function getUnsubscribeSecret() {
  return process.env.UNSUBSCRIBE_SECRET || process.env.JWT_SECRET || "";
}

export function createUnsubscribeToken(email) {
  const secret = getUnsubscribeSecret();
  if (!secret) return "";
  return crypto
    .createHmac("sha256", secret)
    .update(`unsubscribe:${String(email).trim().toLowerCase()}`)
    .digest("hex");
}

function verifyUnsubscribeToken(email, token) {
  if (!token) return false;
  const expected = createUnsubscribeToken(email);
  if (!expected) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(String(token), "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

export function createSubscriberRouter(deps = {}) {
  const subscribersRepo = deps.subscribers || subscribers;
  const usersRepo = deps.users || users;
  const router = express.Router();

// Subscribe - public endpoint
router.post(
  "/subscribe",
  subscriberLimiter,
  validateBody(subscribeSchema),
  asyncHandler(async (req, res) => {
    const { email, name } = req.body;

    // Check if already subscribed
    const existing = await subscribersRepo.findOne({ email: email.toLowerCase() });
    if (existing) {
      if (existing.status === "active") {
        return res.status(409).json({
          ok: false,
          error: { code: "ALREADY_SUBSCRIBED", message: "Email already subscribed" },
        });
      }
      // Reactivate unsubscribed/bounced
      await subscribersRepo.update(email, { status: "active", name: name || "" });
      return res.json({ ok: true, message: "Subscription reactivated" });
    }

    // Create new subscriber
    await subscribersRepo.create({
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

// Unsubscribe - requires signed unsubscribe HMAC token or authenticated email owner
router.post(
  "/unsubscribe",
  subscriberLimiter,
  validateBody(unsubscribeSchema),
  asyncHandler(async (req, res) => {
    const { email, token } = req.body;
    const cleanEmail = email.toLowerCase();

    let authorized = verifyUnsubscribeToken(cleanEmail, token);
    if (!authorized) {
      const authHeader = req.headers.authorization;
      const accessToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
      if (accessToken && process.env.JWT_SECRET) {
        try {
          const decoded = verifyJwtToken(accessToken, process.env.JWT_SECRET);
          if (decoded?.type !== "refresh" && String(decoded?.email || "").trim().toLowerCase() === cleanEmail) {
            const userId = decoded?.userId || decoded?.id;
            const user = userId ? await usersRepo.findById(userId) : null;
            const tokenVer = Number(decoded?.tokenVersion ?? 0);
            const userVer = Number(user?.tokenVersion ?? 0);
            if (user && isAccountActive(user) && tokenVer === userVer) {
              authorized = true;
            }
          }
        } catch {
          authorized = false;
        }
      }
    }

    if (!authorized) {
      throw new AppError({
        statusCode: 403,
        code: "UNSUBSCRIBE_FORBIDDEN",
        message: "A valid unsubscribe token or authenticated account matching this email is required.",
        expose: true,
      });
    }

    const existing = await subscribersRepo.findOne({ email: cleanEmail });
    if (!existing) {
      return res.json({ ok: true, message: "Unsubscribed" });
    }

    await subscribersRepo.update(cleanEmail, { status: "unsubscribed" });

    return res.json({ ok: true, message: "Unsubscribed" });
  })
);

  return router;
}

export default createSubscriberRouter();
