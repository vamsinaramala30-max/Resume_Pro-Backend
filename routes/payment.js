import express from 'express';
import { z } from 'zod';
import authMiddleware from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { paymentLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import { users, payments } from '../lib/db.js';
import { getRazorpayClient, getRazorpayWebhookSecret, isRazorpayConfigured } from '../config/razorpay.js';
import { getBillingConfig, resolveCheckoutPlan } from '../config/plans.js';
import { addDaysFromNow } from '../utils/subscriptions.js';
import { verifyHmacSignature } from '../utils/crypto.js';
import { getEffectiveUserResponse, isActivePremium } from '../utils/premium.js';
import logEvent from '../shared/logging/logger.js';
import rawBodyJsonMiddleware from '../middleware/rawBodyJson.js';

export function createPaymentRouter(deps = {}) {
  const usersRepo = deps.users || users;
  const paymentsRepo = deps.payments || payments;
  const authMw = deps.authMiddleware || authMiddleware;
  const isConfigured = deps.isRazorpayConfigured || isRazorpayConfigured;
  const getClient = deps.getRazorpayClient || getRazorpayClient;
  const getWebhookSecret = deps.getRazorpayWebhookSecret || getRazorpayWebhookSecret;

  const router = express.Router();

  function requireRazorpay(req, res, next) {
    if (!isConfigured()) {
      return next(
        new AppError({
          statusCode: 503,
          code: 'PAYMENT_UNAVAILABLE',
          message: 'Payment processing is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.',
          expose: true,
        })
      );
    }
    next();
  }

  // ===== Public Plan Catalog (Single Source of Truth) =====
  router.get('/plans', (req, res) => {
    const billing = getBillingConfig();
    res.json({
      ok: true,
      currency: billing.currency,
      symbol: billing.symbol,
      locale: billing.locale,
      razorpayEnabled: isConfigured(),
      limits: billing.limits,
      plans: Object.values(billing.plans),
    });
  });

  // ===== Create order =====
  const createOrderSchema = z.object({
    plan: z.string().min(2).max(20),
  });

  router.post(
    '/create-order',
    paymentLimiter,
    requireRazorpay,
    authMw,
    validateBody(createOrderSchema),
    asyncHandler(async (req, res) => {
      const user = await usersRepo.findById(req.user.id);
      if (!user) {
        throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
      }

      const planConfig = resolveCheckoutPlan(req.body.plan);
      if (!planConfig) {
        throw new AppError({ statusCode: 400, code: 'INVALID_PLAN', message: 'Invalid or unsupported plan', expose: true });
      }

      const razorpay = getClient();
      const order = await razorpay.orders.create({
        amount: planConfig.amountMinor,
        currency: planConfig.currency,
        receipt: `rcpt_${req.user.id.slice(0, 8)}_${Date.now()}`,
        notes: {
          userId: req.user.id,
          plan: planConfig.dbPlan,
          planId: planConfig.id,
          durationDays: String(planConfig.durationDays),
        },
      });

      res.json({
        ok: true,
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        razorpayKey: process.env.RAZORPAY_KEY_ID,
        plan: planConfig.dbPlan,
        planId: planConfig.id,
        planName: planConfig.name,
        durationDays: planConfig.durationDays,
      });
    })
  );

  // ===== Verify payment after checkout =====
  const verifySchema = z.object({
    order_id: z.string().min(1),
    payment_id: z.string().min(1),
    razorpay_signature: z.string().min(1),
    plan: z.string().min(2).max(20).optional(),
  });

  router.post(
    '/verify',
    paymentLimiter,
    requireRazorpay,
    authMw,
    validateBody(verifySchema),
    asyncHandler(async (req, res) => {
      const { order_id, payment_id, razorpay_signature } = req.body;
      const secret = deps.keySecret || process.env.RAZORPAY_KEY_SECRET;
      if (!secret) {
        throw new AppError({ statusCode: 500, code: 'CONFIG_ERROR', message: 'RAZORPAY_KEY_SECRET missing' });
      }

      const body = `${order_id}|${payment_id}`;
      const valid = verifyHmacSignature(body, razorpay_signature, secret);
      if (!valid) {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_SIGNATURE',
          message: 'Razorpay signature verification failed',
          expose: true,
        });
      }

      const existingPayment = await paymentsRepo.findOne({ paymentId: payment_id });
      if (existingPayment && existingPayment.userId !== req.user.id) {
        throw new AppError({
          statusCode: 403,
          code: 'PAYMENT_ALREADY_CLAIMED',
          message: 'Payment belongs to another account',
          expose: true,
        });
      }

      // Idempotent replay protection: never re-extend subscription for an already-verified payment
      if (existingPayment && existingPayment.status === 'verified') {
        const currentUser = await usersRepo.findById(req.user.id);
        return res.json({
          ok: true,
          idempotent: true,
          status: 'verified',
          plan: existingPayment.plan,
          subscriptionEndDate: currentUser?.subscriptionEndDate || null,
          user: getEffectiveUserResponse(currentUser),
        });
      }

      let authoritativePlan = req.body.plan || 'PRO_MONTHLY';
      let fetchedOrder = null;
      const razorpay = getClient();
      if (razorpay?.orders?.fetch) {
        try {
          fetchedOrder = await razorpay.orders.fetch(order_id);
          if (fetchedOrder?.notes?.userId && fetchedOrder.notes.userId !== req.user.id) {
            throw new AppError({
              statusCode: 403,
              code: 'ORDER_USER_MISMATCH',
              message: 'Order does not belong to the authenticated user',
              expose: true,
            });
          }
          if (fetchedOrder?.notes?.planId) {
            authoritativePlan = fetchedOrder.notes.planId;
          }
        } catch (err) {
          if (err instanceof AppError) throw err;
          throw new AppError({
            statusCode: 502,
            code: 'ORDER_FETCH_FAILED',
            message: 'Unable to verify order details with Razorpay',
            expose: true,
          });
        }
      }

      const planConfig = resolveCheckoutPlan(authoritativePlan);
      if (!planConfig) {
        throw new AppError({ statusCode: 400, code: 'INVALID_PLAN', message: 'Unsupported plan', expose: true });
      }

      if (fetchedOrder?.amount && Number(fetchedOrder.amount) !== planConfig.amountMinor) {
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_AMOUNT_MISMATCH',
          message: 'Order amount does not match selected plan',
          expose: true,
        });
      }

      const now = new Date();
      const subscriptionEndDate = addDaysFromNow(planConfig.durationDays || 30);

      await paymentsRepo.upsert(
        { paymentId: payment_id },
        {
          userId: req.user.id,
          orderId: order_id,
          paymentId: payment_id,
          amount: planConfig.amountMinor,
          currency: planConfig.currency,
          plan: planConfig.dbPlan,
          status: 'verified',
        }
      );

      const updatedUser = await usersRepo.update(req.user.id, {
        plan: planConfig.dbPlan,
        subscriptionStatus: 'active',
        subscriptionStartDate: now.toISOString(),
        subscriptionEndDate: subscriptionEndDate.toISOString(),
      });

      res.json({
        ok: true,
        status: 'verified',
        plan: planConfig.dbPlan,
        planId: planConfig.id,
        subscriptionEndDate: subscriptionEndDate.toISOString(),
        user: getEffectiveUserResponse(updatedUser),
      });
    })
  );

  // ===== Razorpay webhook =====
  router.post(
    '/webhook',
    rawBodyJsonMiddleware,
    asyncHandler(async (req, res) => {
      const webhookSecret = getWebhookSecret();
      const razorpaySig = req.headers['x-razorpay-signature'];
      const raw = req.rawBody;

      if (!raw) {
        throw new AppError({ statusCode: 500, code: 'WEBHOOK_RAW_BODY_MISSING', message: 'Raw body not available' });
      }

      if (!webhookSecret) {
        if (process.env.NODE_ENV === 'production') {
          throw new AppError({
            statusCode: 503,
            code: 'WEBHOOK_NOT_CONFIGURED',
            message: 'RAZORPAY_WEBHOOK_SECRET is required in production',
          });
        }
        console.warn('[razorpay:webhook] RAZORPAY_WEBHOOK_SECRET missing in non-production; skipping.');
        return res.status(200).json({ received: true, skipped: true });
      }

      if (!razorpaySig) {
        throw new AppError({ statusCode: 400, code: 'INVALID_WEBHOOK', message: 'Missing webhook signature', expose: true });
      }

      const valid = verifyHmacSignature(raw, razorpaySig, webhookSecret);
      if (!valid) {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: 'Webhook signature invalid',
          expose: true,
        });
      }

      const payload = JSON.parse(raw.toString('utf8'));
      const eventType = payload?.event || payload?.payload?.event;
      const event = payload?.payload || payload;

      const paymentEntity = event?.payment?.entity || {};
      const subscriptionEntity = event?.subscription?.entity || {};
      const notes = paymentEntity.notes || subscriptionEntity.notes || {};

      const paymentId = paymentEntity.id || event?.payment_id;
      const orderId = paymentEntity.order_id || null;
      const userId = notes.userId || notes.user_id;
      const durationDays = Number(notes.durationDays) || 30;
      const plan = notes.plan === 'TEAM' ? 'TEAM' : 'PRO';
      const now = new Date();
      const subscriptionEndDate = addDaysFromNow(durationDays);

      const targetUser = userId ? await usersRepo.findById(userId) : null;

      if (eventType === 'payment.captured' || eventType === 'payment.authorized') {
        const existingPayment = paymentId ? await paymentsRepo.findOne({ paymentId }) : null;
        if (existingPayment?.status === 'verified') {
          return res.status(200).json({ received: true, verified: true, idempotent: true, handled: Boolean(targetUser) });
        }

        if (paymentId && targetUser) {
          await paymentsRepo.upsert(
            { paymentId },
            {
              userId: targetUser.id,
              orderId,
              paymentId,
              amount: paymentEntity.amount || getBillingConfig().plans.PRO_MONTHLY.amountMinor,
              currency: paymentEntity.currency || getBillingConfig().currency,
              plan,
              status: 'verified',
            }
          );
        }

        if (targetUser) {
          await usersRepo.update(targetUser.id, {
            plan,
            subscriptionStatus: 'active',
            subscriptionStartDate: now.toISOString(),
            subscriptionEndDate: subscriptionEndDate.toISOString(),
          });
        }
        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      if (eventType === 'payment.failed' && paymentId && targetUser) {
        await paymentsRepo.upsert(
          { paymentId },
          {
            userId: targetUser.id,
            orderId,
            paymentId,
            amount: paymentEntity.amount || 0,
            currency: paymentEntity.currency || getBillingConfig().currency,
            plan,
            status: 'failed',
          }
        );
        return res.status(200).json({ received: true, verified: true, handled: true });
      }

      if (
        eventType === 'subscription.charged_successfully' ||
        eventType === 'subscription.activated' ||
        eventType === 'subscription.updated'
      ) {
        if (targetUser) {
          await usersRepo.update(targetUser.id, {
            plan,
            subscriptionStatus: 'active',
            subscriptionStartDate: now.toISOString(),
            subscriptionEndDate: subscriptionEndDate.toISOString(),
          });
        }
        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      if (
        eventType === 'subscription.canceled' ||
        eventType === 'subscription.halted' ||
        eventType === 'subscription.expired'
      ) {
        if (targetUser) {
          await usersRepo.update(targetUser.id, { subscriptionStatus: 'canceled' });
        }
        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      logEvent({ level: 'info', message: `[razorpay:webhook] Unhandled event: ${eventType}` });
      res.status(200).json({ received: true, verified: true, handled: false });
    })
  );

  // ===== Current subscription status =====
  router.get(
    '/me',
    authMw,
    asyncHandler(async (req, res) => {
      const user = await usersRepo.findById(req.user.id);
      if (!user) {
        throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
      }
      res.json({
        ok: true,
        ...getEffectiveUserResponse(user),
      });
    })
  );

  // ===== Payment history =====
  router.get(
    '/payments/me',
    authMw,
    asyncHandler(async (req, res) => {
      const userPayments = await paymentsRepo.find({ userId: req.user.id });
      res.json({ ok: true, payments: userPayments });
    })
  );

  // ===== Back-compat endpoint =====
  router.post(
    '/',
    authMw,
    asyncHandler(async (req, res) => {
      const user = await usersRepo.findById(req.user.id);
      const premium = isActivePremium(user);
      res.json({
        ok: true,
        userId: req.user.id,
        status: premium ? 'success' : 'inactive',
        premium,
        plan: user?.plan || 'FREE',
        subscriptionEndDate: user?.subscriptionEndDate || null,
      });
    })
  );

  return router;
}

export default createPaymentRouter();
