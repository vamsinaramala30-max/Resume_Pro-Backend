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

  async function acknowledgeWebhook(req, res, details, body) {
    if (details.eventId && webhookEventsRepo?.recordIfNew) {
      const recorded = await webhookEventsRepo.recordIfNew({
        eventId: details.eventId,
        eventType: details.eventType,
        paymentId: details.paymentId,
        orderId: details.orderId,
      });
      if (!recorded) {
        return res.status(200).json({ ...body, idempotent: true });
      }
    }
    return res.status(200).json(body);
  }

  function requireRazorpay(req, res, next) {
    if (!isConfigured()) {
      return next(
        new AppError({
          statusCode: 503,
          code: 'PAYMENT_UNAVAILABLE',
          message: 'Payments are disabled or Razorpay is not configured for the selected mode.',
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
      paymentsEnabled: isConfigured(),
      razorpayEnabled: isConfigured(),
      limits: billing.limits,
      plans: Object.values(billing.plans).filter((plan) => ['FREE', 'PRO_MONTHLY', 'PRO_YEARLY'].includes(plan.id)),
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

      if (
        !order?.id ||
        Number(order.amount) !== planConfig.amountMinor ||
        String(order.currency || '').toUpperCase() !== planConfig.currency
      ) {
        throw new AppError({
          statusCode: 502,
          code: 'ORDER_CREATE_MISMATCH',
          message: 'Payment gateway returned an order with unexpected billing details.',
          expose: true,
        });
      }

      await paymentsRepo.upsert(
        { orderId: order.id },
        {
          userId: req.user.id,
          orderId: order.id,
          paymentId: null,
          amount: planConfig.amountMinor,
          currency: planConfig.currency,
          plan: planConfig.dbPlan,
          planId: planConfig.id,
          status: 'created',
        }
      );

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

      if (existingPayment?.status === 'refunded' || existingPayment?.status === 'partially_refunded') {
        throw new AppError({
          statusCode: 400,
          code: 'PAYMENT_REFUNDED',
          message: 'This payment has been refunded and cannot activate a subscription.',
          expose: true,
        });
      }

      if (existingPayment && existingPayment.status === 'verified') {
        if (existingPayment.orderId !== order_id) {
          throw new AppError({
            statusCode: 403,
            code: 'PAYMENT_ORDER_MISMATCH',
            message: 'Payment does not belong to this order.',
            expose: true,
          });
        }
        return res.json({
          ok: true,
          idempotent: true,
          status: 'verified',
          plan: existingPayment.plan,
          subscriptionEndDate: currentUser?.subscriptionEndDate || null,
          user: getEffectiveUserResponse(currentUser),
        });
      }

      const pendingOrder = await paymentsRepo.findOne({ orderId: order_id });
      if (!pendingOrder || pendingOrder.userId !== req.user.id) {
        throw new AppError({
          statusCode: 403,
          code: 'ORDER_NOT_OWNED',
          message: 'No pending payment order exists for this account.',
          expose: true,
        });
      }
      if (pendingOrder.status !== 'created') {
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_NOT_PAYABLE',
          message: 'This order is no longer awaiting payment.',
          expose: true,
        });
      }

      const razorpay = getClient();
      if (!razorpay?.orders?.fetch || !razorpay?.payments?.fetch) {
        throw new AppError({
          statusCode: 502,
          code: 'PAYMENT_VERIFICATION_UNAVAILABLE',
          message: 'Payment verification service unavailable',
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

      const planConfig = resolveCheckoutPlan(pendingOrder.planId);
      const orderOwnerId = fetchedOrder?.notes?.userId || fetchedOrder?.notes?.user_id;
      const orderPlanId = fetchedOrder?.notes?.planId;
      if (
        !planConfig ||
        !orderOwnerId ||
        orderOwnerId !== req.user.id ||
        orderOwnerId !== pendingOrder.userId ||
        orderPlanId !== pendingOrder.planId ||
        Number(pendingOrder.amount) !== planConfig.amountMinor
      ) {
        await recordSecurityAudit({
          userId: req.user.id,
          actorId: req.user.id,
          eventType: 'PAYMENT_VERIFICATION_FAILED',
          status: 'rejected',
          req,
          metadata: { orderId: order_id, paymentId: payment_id, reason: 'PENDING_ORDER_MISMATCH' },
          auditRepo,
        });
        throw new AppError({
          statusCode: 403,
          code: 'ORDER_DETAILS_MISMATCH',
          message: 'The payment order details could not be matched to this account.',
          expose: true,
        });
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

      if (String(fetchedOrder.currency || '').toUpperCase() !== planConfig.currency) {
        throw new AppError({
          statusCode: 400,
          code: 'ORDER_CURRENCY_MISMATCH',
          message: 'Order currency does not match selected plan',
          expose: true,
        });
      }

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
        fetchedPayment.id !== payment_id ||
        fetchedPayment.order_id !== order_id ||
        String(fetchedPayment.status || '').toLowerCase() !== 'captured' ||
        Number(fetchedPayment.amount) !== planConfig.amountMinor ||
        String(fetchedPayment.currency || '').toUpperCase() !== planConfig.currency
      ) {
        throw new AppError({
          statusCode: 400,
          code: 'PAYMENT_INVALID',
          message: 'Payment is not captured or its amount, currency, or order does not match.',
          expose: true,
        });
      }

      if (!paymentsRepo.activateVerifiedOrder) {
        throw new AppError({
          statusCode: 503,
          code: 'BILLING_MIGRATION_REQUIRED',
          message: 'Payment settlement is unavailable until the billing migration is applied.',
          expose: true,
        });
      }
      const settlement = await paymentsRepo.activateVerifiedOrder({
        orderId: order_id,
        paymentId: payment_id,
        userId: req.user.id,
        planId: planConfig.id,
        amount: planConfig.amountMinor,
        currency: planConfig.currency,
      });
      const updatedUser = await usersRepo.findById(req.user.id);
      if (!updatedUser || !settlement?.subscriptionEndDate) {
        throw new AppError({
          statusCode: 503,
          code: 'PAYMENT_SETTLEMENT_INCOMPLETE',
          message: 'Payment settlement could not be confirmed. Contact support before retrying payment.',
          expose: true,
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
          subscriptionEndDate: settlement.subscriptionEndDate,
        },
        auditRepo,
      });

      res.json({
        ok: true,
        status: 'verified',
        plan: planConfig.dbPlan,
        planId: planConfig.id,
        idempotent: !settlement.activated,
        subscriptionEndDate: isFounderUser(updatedUser) ? null : settlement.subscriptionEndDate,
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
        throw new AppError({
          statusCode: 503,
          code: 'WEBHOOK_NOT_CONFIGURED',
          message: 'RAZORPAY_WEBHOOK_SECRET is required to process payment notifications.',
        });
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

      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new AppError({
          statusCode: 400,
          code: 'INVALID_WEBHOOK_BODY',
          message: 'Webhook payload is not valid JSON.',
          expose: true,
        });
      }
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

      if (!eventType) {
        throw new AppError({ statusCode: 400, code: 'INVALID_WEBHOOK_BODY', message: 'Webhook event type is missing.', expose: true });
      }

      if (eventId && webhookEventsRepo?.isProcessed) {
        const alreadyProcessed = await webhookEventsRepo.isProcessed(eventId);
        if (alreadyProcessed) {
          return res.status(200).json({ received: true, verified: true, idempotent: true });
        }
      }

      let existingPayment = paymentId ? await paymentsRepo.findOne({ paymentId }) : null;
      if (!existingPayment && orderId) {
        existingPayment = await paymentsRepo.findOne({ orderId });
      }
      const resolvedOrderId = orderId || existingPayment?.orderId || null;
      const targetUser = existingPayment?.userId ? await usersRepo.findById(existingPayment.userId) : null;
      const now = new Date();
      const webhookDetails = { eventId, eventType, paymentId, orderId: resolvedOrderId };

      if (eventType === 'payment.authorized') {
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'PAYMENT_AUTHORIZED_PENDING',
          req,
          metadata: { paymentId, orderId },
          auditRepo,
        });
        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true, verified: true, handled: false, pendingCapture: true,
        });
      }

      if (eventType === 'payment.captured' || eventType === 'order.paid') {
        if (!existingPayment || !paymentId || !resolvedOrderId || !targetUser) {
          throw new AppError({
            statusCode: 503,
            code: 'PAYMENT_ORDER_UNKNOWN',
            message: 'Captured payment does not match a stored pending order.',
            expose: true,
          });
        }
        if (existingPayment.status === 'refunded' || existingPayment.status === 'partially_refunded') {
          return acknowledgeWebhook(req, res, webhookDetails, {
            received: true, verified: true, idempotent: true, handled: false,
          });
        }
        if (existingPayment.status === 'verified') {
          if (existingPayment.orderId !== resolvedOrderId || existingPayment.paymentId !== paymentId) {
            throw new AppError({
              statusCode: 403,
              code: 'PAYMENT_ORDER_MISMATCH',
              message: 'Captured payment does not match its stored order.',
              expose: true,
            });
          }
          return acknowledgeWebhook(req, res, webhookDetails, {
            received: true, verified: true, idempotent: true, handled: true,
          });
        }

        const planConfig = resolveCheckoutPlan(existingPayment.planId);
        const noteUserId = notes.userId || notes.user_id || null;
        if (
          !planConfig ||
          existingPayment.orderId !== resolvedOrderId ||
          existingPayment.status !== 'created' ||
          (noteUserId && noteUserId !== existingPayment.userId) ||
          (notes.planId && notes.planId !== existingPayment.planId)
        ) {
          await recordSecurityAudit({
            userId: targetUser?.id || null,
            eventType: 'PAYMENT_WEBHOOK_REJECTED',
            status: 'rejected',
            req,
            metadata: { eventType, paymentId, orderId: resolvedOrderId, reason: 'PENDING_ORDER_MISMATCH' },
            auditRepo,
          });
          throw new AppError({
            statusCode: 400,
            code: 'PAYMENT_ORDER_MISMATCH',
            message: 'Captured payment details do not match the stored order.',
            expose: true,
          });
        }

        const entityAmount = Number(paymentEntity.amount);
        const entityCurrency = String(paymentEntity.currency || '').toUpperCase();
        if (
          paymentEntity.id !== paymentId ||
          paymentEntity.order_id !== resolvedOrderId ||
          String(paymentEntity.status || '').toLowerCase() !== 'captured' ||
          entityAmount !== planConfig.amountMinor ||
          entityCurrency !== planConfig.currency
        ) {
          await recordSecurityAudit({
            userId: targetUser?.id || null,
            eventType: 'PAYMENT_WEBHOOK_REJECTED',
            status: 'rejected',
            req,
            metadata: {
              eventType,
              paymentId,
              orderId: resolvedOrderId,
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

        if (!paymentsRepo.activateVerifiedOrder) {
          throw new AppError({
            statusCode: 503,
            code: 'BILLING_MIGRATION_REQUIRED',
            message: 'Payment settlement is unavailable until the billing migration is applied.',
            expose: true,
          });
        }
        const settlement = await paymentsRepo.activateVerifiedOrder({
          orderId: resolvedOrderId,
          paymentId,
          userId: targetUser.id,
          planId: planConfig.id,
          amount: planConfig.amountMinor,
          currency: planConfig.currency,
        });

        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'SUBSCRIPTION_ACTIVATED',
          req,
          metadata: {
            source: 'webhook',
            eventType,
            paymentId,
            orderId: resolvedOrderId,
            planId: planConfig.id,
            subscriptionEndDate: settlement?.subscriptionEndDate || null,
          },
          auditRepo,
        });

        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true,
          verified: true,
          handled: Boolean(settlement?.subscriptionEndDate),
          idempotent: !settlement?.activated,
        });
      }

      if (eventType === 'payment.failed') {
        if (existingPayment?.status === 'created') {
          await paymentsRepo.update(existingPayment.id, {
            status: 'failed',
            paymentId: paymentId || existingPayment.paymentId,
            webhookEventId: eventId || null,
          });
        }
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: 'PAYMENT_FAILED',
          status: 'failure',
          req,
          metadata: { paymentId, orderId: resolvedOrderId },
          auditRepo,
        });
        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true, verified: true, handled: Boolean(existingPayment),
        });
      }

      if (eventType === 'refund.created') {
        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true, verified: true, handled: false, pendingRefund: true,
        });
      }

      if (eventType === 'payment.refunded' || eventType === 'refund.processed') {
        const refundId = refundEntity.id || (eventType === 'payment.refunded' ? `${paymentId}:full-refund` : null);
        const refundAmount = Number(
          refundEntity.amount ||
          paymentEntity.amount_refunded ||
          (eventType === 'payment.refunded' ? paymentEntity.amount : 0)
        );
        if (!existingPayment || !paymentId || !refundId || !Number.isSafeInteger(refundAmount) || refundAmount <= 0) {
          throw new AppError({
            statusCode: 503,
            code: 'REFUND_DETAILS_UNAVAILABLE',
            message: 'Refund notification could not be matched to a settled payment.',
            expose: true,
          });
        }
        if (!paymentsRepo.recordRefund) {
          throw new AppError({
            statusCode: 503,
            code: 'BILLING_MIGRATION_REQUIRED',
            message: 'Refund processing is unavailable until the billing migration is applied.',
            expose: true,
          });
        }
        const result = await paymentsRepo.recordRefund({
          paymentId,
          refundId,
          amount: refundAmount,
        });
        await recordSecurityAudit({
          userId: targetUser?.id || null,
          eventType: result?.refunded ? 'PAYMENT_REFUNDED' : 'PAYMENT_PARTIALLY_REFUNDED',
          req,
          metadata: { paymentId, refundId, refundAmount: result?.refundAmount || refundAmount },
          auditRepo,
        });
        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true,
          verified: true,
          handled: Boolean(result),
          status: result?.status || 'unknown',
          idempotent: existingPayment.status === 'refunded',
        });
      }

      if (eventType.startsWith('subscription.')) {
        return acknowledgeWebhook(req, res, webhookDetails, {
          received: true, verified: true, handled: false, message: 'Recurring gateway subscriptions are not enabled.',
        });
      }

      logEvent({ level: 'info', message: `[razorpay:webhook] Unhandled event: ${eventType}` });
      return acknowledgeWebhook(req, res, webhookDetails, { received: true, verified: true, handled: false });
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

  router.post(
    '/cancel',
    paymentLimiter,
    authMw,
    verifiedMw,
    asyncHandler(async (req, res) => {
      const user = await usersRepo.findById(req.user.id);
      if (!user) {
        throw new AppError({ statusCode: 401, code: 'UNAUTHENTICATED', message: 'User not found', expose: true });
      }
      if (isFounderUser(user)) {
        throw new AppError({
          statusCode: 400,
          code: 'FOUNDER_NOT_CANCELLABLE',
          message: 'Founder Premium is a lifetime entitlement and cannot be cancelled.',
          expose: true,
        });
      }
      if (!isActivePremium(user) || !user.subscriptionEndDate) {
        throw new AppError({
          statusCode: 400,
          code: 'NO_ACTIVE_SUBSCRIPTION',
          message: 'There is no active paid subscription to cancel.',
          expose: true,
        });
      }
      if (user.cancelAtPeriodEnd || user.subscriptionStatus === 'canceled') {
        return res.json({
          ok: true,
          idempotent: true,
          user: getEffectiveUserResponse(user),
        });
      }

      const updatedUser = await usersRepo.update(req.user.id, {
        subscriptionStatus: 'canceled',
        cancelAtPeriodEnd: true,
        subscriptionCancelledAt: new Date().toISOString(),
      });
      await recordSecurityAudit({
        userId: req.user.id,
        actorId: req.user.id,
        eventType: 'SUBSCRIPTION_CANCELED',
        req,
        metadata: {
          subscriptionEndDate: user.subscriptionEndDate,
          policy: 'paid_access_remains_until_period_end',
        },
        auditRepo,
      });

      res.json({
        ok: true,
        message: 'Premium will remain available until the end of the paid period. Purchases do not auto-renew.',
        user: getEffectiveUserResponse(updatedUser),
      });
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
