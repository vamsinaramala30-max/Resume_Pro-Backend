import express from 'express';
import { z } from 'zod';
import authMiddleware, { requireVerifiedEmail } from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { validateBody } from '../middleware/validate.js';
import { paymentLimiter } from '../middleware/rateLimiters.js';
import AppError from '../shared/errors/AppError.js';
import { users, payments, paymentWebhookEvents, securityAuditLogs } from '../lib/db.js';
import { getRazorpayClient, getRazorpayWebhookSecret, isRazorpayConfigured } from '../config/razorpay.js';
import { getBillingConfig, resolveCheckoutPlan } from '../config/plans.js';
import { extendSubscriptionEndDate } from '../utils/subscriptions.js';
import { verifyHmacSignature } from '../utils/crypto.js';
import { getEffectiveUserResponse, isActivePremium, isFounderUser } from '../utils/premium.js';
import { recordSecurityAudit } from '../services/auditLog.service.js';
import logEvent from '../shared/logging/logger.js';
import rawBodyJsonMiddleware from '../middleware/rawBodyJson.js';

export function createPaymentRouter(deps = {}) {
  const usersRepo = deps.users || users;
  const paymentsRepo = deps.payments || payments;
  const webhookEventsRepo = deps.paymentWebhookEvents || paymentWebhookEvents;
  const auditRepo = deps.securityAuditLogs || securityAuditLogs;
  const authMw = deps.authMiddleware || authMiddleware;
  const verifiedMw = deps.requireVerifiedEmail || requireVerifiedEmail;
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
    verifiedMw,
    validateBody(createOrderSchema),
    asyncHandler(async (req, res) => {
      const user = await usersRepo.findById(req.user.id);
      if (!user) {
        throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
      }

      if (isFounderUser(user)) {
        throw new AppError({
          statusCode: 400,
          code: 'ALREADY_LIFETIME_ENTITLED',
          message: 'Your Founder lifetime plan already includes full access.',
          expose: true,
        });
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

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'PAYMENT_ORDER_CREATED',
        req,
        metadata: { orderId: order.id, planId: planConfig.id, amount: planConfig.amountMinor, currency: planConfig.currency },
        auditRepo,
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
    verifiedMw,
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
        await recordSecurityAudit({
          userId: req.user.id,
          actorId: req.user.id,
          eventType: 'PAYMENT_VERIFICATION_FAILED',
          status: 'rejected',
          req,
          metadata: { orderId: order_id, paymentId: payment_id, reason: 'INVALID_SIGNATURE' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_SIGNATURE',
          message: 'Razorpay signature verification failed',
          expose: true,
        });
      }

      const currentUser = await usersRepo.findById(req.user.id);
      if (!currentUser) {
        throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
      }

      const existingPayment = await paymentsRepo.findOne({ paymentId: payment_id });
      if (existingPayment && existingPayment.userId !== req.user.id) {
        await recordSecurityAudit({
          userId: req.user.id,
          actorId: req.user.id,
          eventType: 'PAYMENT_VERIFICATION_FAILED',
          status: 'rejected',
          req,
          metadata: { orderId: order_id, paymentId: payment_id, reason: 'PAYMENT_ALREADY_CLAIMED' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 403,
          code: 'PAYMENT_ALREADY_CLAIMED',
          message: 'Payment belongs to another account',
          expose: true,
        });
      }

      if (existingPayment && existingPayment.status === 'refunded') {
        throw new AppError({
          statusCode: 400,
          code: 'PAYMENT_REFUNDED',
          message: 'This payment has been refunded and cannot activate a subscription.',
          expose: true,
        });
      }

      // Idempotent replay protection: never re-extend subscription for an already-verified payment
      if (existingPayment && existingPayment.status === 'verified') {
        return res.json({
          ok: true,
          idempotent: true,
          status: 'verified',
          plan: existingPayment.plan,
          subscriptionEndDate: currentUser?.subscriptionEndDate || null,
          user: getEffectiveUserResponse(currentUser),
        });
      }

      const razorpay = getClient();
      if (!razorpay?.orders?.fetch) {
        throw new AppError({
          statusCode: 502,
          code: 'ORDER_FETCH_FAILED',
          message: 'Order verification service unavailable',
          expose: true,
        });
      }

      let fetchedOrder;
      try {
        fetchedOrder = await razorpay.orders.fetch(order_id);
      } catch {
        throw new AppError({
          statusCode: 502,
          code: 'ORDER_FETCH_FAILED',
          message: 'Unable to verify order details with Razorpay',
          expose: true,
        });
      }

      if (!fetchedOrder || fetchedOrder.id !== order_id) {
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found on payment gateway',
          expose: true,
        });
      }

      const orderOwnerId = fetchedOrder?.notes?.userId || fetchedOrder?.notes?.user_id;
      if (!orderOwnerId || orderOwnerId !== req.user.id) {
        await recordSecurityAudit({
          userId: req.user.id,
          actorId: req.user.id,
          eventType: 'PAYMENT_VERIFICATION_FAILED',
          status: 'rejected',
          req,
          metadata: { orderId: order_id, paymentId: payment_id, reason: 'ORDER_USER_MISMATCH' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 403,
          code: 'ORDER_USER_MISMATCH',
          message: 'Order does not belong to the authenticated user',
          expose: true,
        });
      }

      const authoritativePlan = fetchedOrder?.notes?.planId || fetchedOrder?.notes?.plan;
      const planConfig = resolveCheckoutPlan(authoritativePlan);
      if (!planConfig) {
        throw new AppError({ statusCode: 400, code: 'INVALID_PLAN', message: 'Unsupported plan', expose: true });
      }

      if (Number(fetchedOrder.amount) !== planConfig.amountMinor) {
        await recordSecurityAudit({
          userId: req.user.id,
          actorId: req.user.id,
          eventType: 'PAYMENT_VERIFICATION_FAILED',
          status: 'rejected',
          req,
          metadata: { orderId: order_id, paymentId: payment_id, reason: 'ORDER_AMOUNT_MISMATCH' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_AMOUNT_MISMATCH',
          message: 'Order amount does not match selected plan',
          expose: true,
        });
      }

      if (fetchedOrder.currency && String(fetchedOrder.currency).toUpperCase() !== planConfig.currency) {
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_CURRENCY_MISMATCH',
          message: 'Order currency does not match selected plan',
          expose: true,
        });
      }

      if (razorpay?.payments?.fetch) {
        let fetchedPayment;
        try {
          fetchedPayment = await razorpay.payments.fetch(payment_id);
        } catch {
          throw new AppError({
            statusCode: 502,
            code: 'PAYMENT_FETCH_FAILED',
            message: 'Unable to verify payment status with Razorpay',
            expose: true,
          });
        }
        if (
          !fetchedPayment ||
          (fetchedPayment.order_id && fetchedPayment.order_id !== order_id) ||
          !['captured', 'authorized'].includes(String(fetchedPayment.status || '').toLowerCase()) ||
          Number(fetchedPayment.amount) !== planConfig.amountMinor ||
          (fetchedPayment.currency && String(fetchedPayment.currency).toUpperCase() !== planConfig.currency)
        ) {
          throw new AppError({
            statusCode: 400,
            code: 'PAYMENT_INVALID',
            message: 'Payment details did not match verified order.',
            expose: true,
          });
        }
      }

      const now = new Date();
      const subscriptionEndDate = extendSubscriptionEndDate(currentUser, planConfig.durationDays || 30, now);
      const subscriptionStartDate =
        isActivePremium(currentUser) && currentUser.subscriptionStartDate
          ? currentUser.subscriptionStartDate
          : now.toISOString();

      await paymentsRepo.upsert(
        { paymentId: payment_id },
        {
          userId: req.user.id,
          orderId: order_id,
          paymentId: payment_id,
          amount: planConfig.amountMinor,
          currency: planConfig.currency,
          plan: planConfig.dbPlan,
          planId: planConfig.id,
          status: 'verified',
        }
      );

      let updatedUser = currentUser;
      if (!isFounderUser(currentUser)) {
        updatedUser = await usersRepo.update(req.user.id, {
          plan: planConfig.dbPlan,
          entitlementTier: planConfig.id,
          subscriptionStatus: 'active',
          subscriptionStartDate,
          subscriptionEndDate: subscriptionEndDate.toISOString(),
        });
      }

      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'PAYMENT_VERIFIED',
        req,
        metadata: {
          orderId: order_id,
          paymentId: payment_id,
          planId: planConfig.id,
          amount: planConfig.amountMinor,
          currency: planConfig.currency,
          subscriptionEndDate: subscriptionEndDate.toISOString(),
        },
        auditRepo,
      });

      res.json({
        ok: true,
        status: 'verified',
        plan: planConfig.dbPlan,
        planId: planConfig.id,
        subscriptionEndDate: isFounderUser(updatedUser) ? null : subscriptionEndDate.toISOString(),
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
        await recordSecurityAudit({
          eventType: 'PAYMENT_WEBHOOK_REJECTED',
          status: 'rejected',
          req,
          metadata: { reason: 'INVALID_WEBHOOK_SIGNATURE' },
          auditRepo,
        });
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
      const orderEntity = event?.order?.entity || {};
      const subscriptionEntity = event?.subscription?.entity || {};
      const refundEntity = event?.refund?.entity || {};
      const notes = paymentEntity.notes || orderEntity.notes || subscriptionEntity.notes || {};

      const paymentId = refundEntity.payment_id || paymentEntity.id || event?.payment_id || null;
      const orderId = paymentEntity.order_id || orderEntity.id || null;
      const eventId = req.headers['x-razorpay-event-id'] ? String(req.headers['x-razorpay-event-id']) : null;

      if (eventId && webhookEventsRepo?.recordIfNew) {
        const isNew = await webhookEventsRepo
          .recordIfNew({ eventId, eventType, paymentId, orderId })
          .catch(() => true);
        if (!isNew) {
          return res.status(200).json({ received: true, verified: true, idempotent: true });
        }
      }

      const userId = notes.userId || notes.user_id || null;
      const existingPayment = paymentId ? await paymentsRepo.findOne({ paymentId }) : null;
      const resolvedUserId = userId || existingPayment?.userId || null;
      const targetUser = resolvedUserId ? await usersRepo.findById(resolvedUserId) : null;
      const now = new Date();

      if (eventType === 'payment.authorized') {
        // Authorization alone does not settle funds; wait for payment.captured / order.paid.
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'PAYMENT_AUTHORIZED_PENDING',
          req,
          metadata: { paymentId, orderId },
          auditRepo,
        });
        return res.status(200).json({ received: true, verified: true, handled: false, pendingCapture: true });
      }

      if (eventType === 'payment.captured' || eventType === 'order.paid') {
        if (existingPayment?.status === 'verified') {
          return res.status(200).json({ received: true, verified: true, idempotent: true, handled: Boolean(targetUser) });
        }
        if (existingPayment?.status === 'refunded') {
          return res.status(200).json({ received: true, verified: true, idempotent: true, handled: false });
        }

        const planConfig = resolveCheckoutPlan(notes.planId || notes.plan || existingPayment?.planId || existingPayment?.plan);
        if (!planConfig) {
          await recordSecurityAudit({
            userId: targetUser?.id || null,
            eventType: 'PAYMENT_WEBHOOK_REJECTED',
            status: 'rejected',
            req,
            metadata: { eventType, paymentId, orderId, reason: 'INVALID_PLAN' },
            auditRepo,
          });
          throw new AppError({ statusCode: 400, code: 'INVALID_PLAN', message: 'Unsupported plan in webhook', expose: true });
        }

        const entityAmount = Number(paymentEntity.amount ?? orderEntity.amount);
        const entityCurrency = String(paymentEntity.currency || orderEntity.currency || '').toUpperCase();
        if (entityAmount !== planConfig.amountMinor || entityCurrency !== planConfig.currency) {
          await recordSecurityAudit({
            userId: targetUser?.id || null,
            eventType: 'PAYMENT_WEBHOOK_REJECTED',
            status: 'rejected',
            req,
            metadata: {
              eventType,
              paymentId,
              orderId,
              reason: 'AMOUNT_OR_CURRENCY_MISMATCH',
              receivedAmount: entityAmount,
              expectedAmount: planConfig.amountMinor,
              receivedCurrency: entityCurrency,
              expectedCurrency: planConfig.currency,
            },
            auditRepo,
          });
          throw new AppError({
            statusCode: 400,
            code: 'PAYMENT_AMOUNT_MISMATCH',
            message: 'Webhook payment amount or currency does not match plan configuration',
            expose: true,
          });
        }

        if (existingPayment && targetUser && existingPayment.userId !== targetUser.id) {
          throw new AppError({ statusCode: 403, code: 'PAYMENT_ALREADY_CLAIMED', message: 'Payment belongs to another user', expose: true });
        }

        if (paymentId && targetUser) {
          await paymentsRepo.upsert(
            { paymentId },
            {
              userId: targetUser.id,
              orderId,
              paymentId,
              amount: planConfig.amountMinor,
              currency: planConfig.currency,
              plan: planConfig.dbPlan,
              planId: planConfig.id,
              status: 'verified',
              webhookEventId: eventId || null,
            }
          );
        }

        if (targetUser && !isFounderUser(targetUser)) {
          const subscriptionEndDate = extendSubscriptionEndDate(targetUser, planConfig.durationDays || 30, now);
          const subscriptionStartDate =
            isActivePremium(targetUser) && targetUser.subscriptionStartDate
              ? targetUser.subscriptionStartDate
              : now.toISOString();

          await usersRepo.update(targetUser.id, {
            plan: planConfig.dbPlan,
            entitlementTier: planConfig.id,
            subscriptionStatus: 'active',
            subscriptionStartDate,
            subscriptionEndDate: subscriptionEndDate.toISOString(),
          });
        }

        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'SUBSCRIPTION_ACTIVATED',
          req,
          metadata: { source: 'webhook', eventType, paymentId, orderId, planId: planConfig.id },
          auditRepo,
        });

        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      if (eventType === 'payment.failed' && paymentId && targetUser) {
        const planConfig = resolveCheckoutPlan(notes.planId || notes.plan) || getBillingConfig().plans.PRO_MONTHLY;
        await paymentsRepo.upsert(
          { paymentId },
          {
            userId: targetUser.id,
            orderId,
            paymentId,
            amount: Number(paymentEntity.amount) || 0,
            currency: String(paymentEntity.currency || getBillingConfig().currency).toUpperCase(),
            plan: planConfig.dbPlan,
            planId: planConfig.id,
            status: 'failed',
            webhookEventId: eventId || null,
          }
        );
        await recordSecurityAudit({
          userId: targetUser.id,
          eventType: 'PAYMENT_FAILED',
          status: 'failure',
          req,
          metadata: { paymentId, orderId },
          auditRepo,
        });
        return res.status(200).json({ received: true, verified: true, handled: true });
      }

      if (eventType === 'payment.refunded' || eventType === 'refund.processed' || eventType === 'refund.created') {
        if (existingPayment?.status === 'refunded') {
          return res.status(200).json({ received: true, verified: true, idempotent: true, handled: Boolean(targetUser) });
        }

        if (paymentId && (existingPayment || targetUser)) {
          await paymentsRepo.upsert(
            { paymentId },
            {
              userId: existingPayment?.userId || targetUser?.id,
              orderId: existingPayment?.orderId || orderId,
              paymentId,
              amount: existingPayment?.amount || Number(paymentEntity.amount || refundEntity.amount || 0),
              currency: existingPayment?.currency || String(paymentEntity.currency || getBillingConfig().currency).toUpperCase(),
              plan: existingPayment?.plan || 'PRO',
              planId: existingPayment?.planId || null,
              status: 'refunded',
              refundId: refundEntity.id || null,
              refundedAt: now.toISOString(),
              webhookEventId: eventId || null,
            }
          );
        }

        if (targetUser && !isFounderUser(targetUser)) {
          const allUserPayments = await paymentsRepo.find({ userId: targetUser.id }).catch(() => []);
          const hasOtherActiveVerified = allUserPayments.some(
            (p) => p.paymentId !== paymentId && p.status === 'verified'
          );
          if (!hasOtherActiveVerified) {
            await usersRepo.update(targetUser.id, {
              plan: 'FREE',
              entitlementTier: 'FREE',
              subscriptionStatus: 'inactive',
              subscriptionEndDate: now.toISOString(),
            });
          }
        }

        await recordSecurityAudit({
          userId: targetUser?.id || existingPayment?.userId || null,
          eventType: 'PAYMENT_REFUNDED',
          req,
          metadata: { paymentId, refundId: refundEntity.id || null },
          auditRepo,
        });

        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser || existingPayment) });
      }

      if (
        eventType === 'subscription.charged_successfully' ||
        eventType === 'subscription.charged' ||
        eventType === 'subscription.activated' ||
        eventType === 'subscription.updated'
      ) {
        const planConfig = resolveCheckoutPlan(notes.planId || notes.plan);
        if (!planConfig) {
          throw new AppError({ statusCode: 400, code: 'INVALID_PLAN', message: 'Unsupported plan in subscription webhook', expose: true });
        }

        if (targetUser && !isFounderUser(targetUser)) {
          const subscriptionEndDate = extendSubscriptionEndDate(targetUser, planConfig.durationDays || 30, now);
          const subscriptionStartDate =
            isActivePremium(targetUser) && targetUser.subscriptionStartDate
              ? targetUser.subscriptionStartDate
              : now.toISOString();

          await usersRepo.update(targetUser.id, {
            plan: planConfig.dbPlan,
            entitlementTier: planConfig.id,
            subscriptionStatus: 'active',
            subscriptionStartDate,
            subscriptionEndDate: subscriptionEndDate.toISOString(),
          });
        }
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'SUBSCRIPTION_ACTIVATED',
          req,
          metadata: { source: 'webhook', eventType, planId: planConfig.id },
          auditRepo,
        });
        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      if (eventType === 'subscription.canceled') {
        // Retain paid access until existing subscriptionEndDate; isActivePremium checks subscriptionEndDate > now.
        if (targetUser && !isFounderUser(targetUser)) {
          await usersRepo.update(targetUser.id, { subscriptionStatus: 'canceled' });
        }
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'SUBSCRIPTION_CANCELED',
          req,
          metadata: { eventType },
          auditRepo,
        });
        return res.status(200).json({ received: true, verified: true, handled: Boolean(targetUser) });
      }

      if (eventType === 'subscription.halted' || eventType === 'subscription.expired') {
        if (targetUser && !isFounderUser(targetUser)) {
          await usersRepo.update(targetUser.id, {
            subscriptionStatus: eventType === 'subscription.halted' ? 'past_due' : 'inactive',
            plan: eventType === 'subscription.expired' ? 'FREE' : targetUser.plan,
            entitlementTier: eventType === 'subscription.expired' ? 'FREE' : targetUser.entitlementTier,
          });
        }
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'SUBSCRIPTION_EXPIRED',
          req,
          metadata: { eventType },
          auditRepo,
        });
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
