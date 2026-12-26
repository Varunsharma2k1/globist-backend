/**
 * /api/payments
 *
 *   POST /webhook        Razorpay webhooks (raw body, signature checked) — no auth
 *   GET  /config         what the app's checkout needs (public; no secrets)
 *   POST /verify         { orderId, paymentId, signature } after Razorpay Checkout succeeds
 *   GET  /               my payments, newest first (?limit=&before=)
 *   GET  /:id            one of my payments, with its attempts and refunds
 *   POST /mock/confirm   no Razorpay keys, not on production: { paymentId } or { bookingId, kind }
 */
const express = require('express');
const mongoose = require('mongoose');
const env = require('../../config/env');
const { auth } = require('../../shared/middleware/auth');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler, HttpError } = require('../../shared/http');
const razorpay = require('../../integrations/razorpay');
const payments = require('./payments.service');
const refunds = require('./refunds.service');
const webhooks = require('./webhooks.service');
const { Payment, PaymentAttempt, Refund } = require('./payment.models');

/** The booking a payment belongs to, as the app knows it. */
async function bookingOf(payment) {
  if (payment.kind === 'stay') {
    const { StayBooking } = require('../stays/stay.models');
    return StayBooking.findById(payment.booking).select('-clientKey').lean();
  }
  return require('../booking/booking.model').findById(payment.booking);
}

/**
 * Webhook router: mounted BEFORE express.json() with a raw body, because the
 * HMAC is computed over the exact bytes Razorpay sent. Answers 200 once the
 * event is stored (processing failures are retried by the webhook job), and
 * 400 for a bad signature so a forged call gets nothing.
 */
const webhookRouter = express.Router();
webhookRouter.post(
  '/webhook',
  express.raw({ type: '*/*', limit: '1mb' }),
  asyncHandler(async (req, res) => {
    const { event, duplicate } = await webhooks.receive(req.body, req.headers);
    if (!duplicate) await webhooks.processEvent(event._id);
    res.json({ ok: true, duplicate });
  })
);

const router = express.Router();

// GET /api/payments/config — the app asks this rather than hard-coding anything,
// so turning payments on is a server setting.
router.get('/config', (req, res) => {
  const stayPayments = require('../stays/stays.payments');
  res.json({
    gateway: razorpay.live() ? 'razorpay' : 'mock',
    keyId: razorpay.publicKeyId(),
    currency: 'INR',
    trips: { online: env.payments.tripsOnline, holdMinutes: env.payments.holdMinutes },
    stays: { online: stayPayments.online(), holdMinutes: env.payments.holdMinutes },
  });
});

// POST /api/payments/verify — the Checkout success callback from the app.
router.post(
  '/verify',
  auth,
  rateLimit({ name: 'payments-verify', max: 30 }),
  asyncHandler(async (req, res) => {
    const { orderId, paymentId, signature } = req.body || {};
    const { payment, verifying } = await payments.verifyCheckout(req.user, { orderId, paymentId, signature });
    res.json({ payment: payments.publicView(payment), booking: await bookingOf(payment), verifying });
  })
);

// GET /api/payments — my payment history.
router.get(
  '/',
  auth,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const filter = { user: req.user._id };
    if (typeof req.query.before === 'string' && req.query.before) {
      if (!mongoose.isValidObjectId(req.query.before)) throw new HttpError(400, 'Bad cursor');
      filter._id = { $lt: new mongoose.Types.ObjectId(req.query.before) };
    }
    const rows = await Payment.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();
    const items = rows.slice(0, limit).map(payments.publicView);
    res.json({ items, nextCursor: rows.length > limit ? String(items[items.length - 1]._id) : null });
  })
);

// POST /api/payments/mock/confirm — no Razorpay keys: "the traveller paid".
// Your computer and the staging server only; never the real production server.
router.post(
  '/mock/confirm',
  auth,
  asyncHandler(async (req, res) => {
    // Staging runs with NODE_ENV=production, so it's let through by name.
    const realProduction = env.isProd && !env.isStaging;
    if (razorpay.live() || realProduction) throw new HttpError(404, 'Not found');
    const { paymentId, bookingId, kind = 'trip' } = req.body || {};
    let payment;
    if (paymentId && mongoose.isValidObjectId(paymentId)) {
      payment = await Payment.findOne({ _id: paymentId, user: req.user._id });
    } else if (bookingId && mongoose.isValidObjectId(bookingId)) {
      payment = await Payment.findOne({ kind, booking: bookingId, user: req.user._id, isOpen: true });
    }
    if (!payment) throw new HttpError(404, 'No payment waiting for this booking');
    const paid = await payments.mockConfirm(payment);
    res.json({ payment: payments.publicView(paid), booking: await bookingOf(paid) });
  })
);

// GET /api/payments/:id — one of my payments, with every attempt and refund.
router.get(
  '/:id',
  auth,
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'Payment not found');
    const payment = await Payment.findOne({ _id: req.params.id, user: req.user._id }).lean();
    if (!payment) throw new HttpError(404, 'Payment not found');
    const [attempts, refundList] = await Promise.all([
      PaymentAttempt.find({ payment: payment._id }).sort({ attemptNumber: 1 }).lean(),
      Refund.find({ payment: payment._id }).sort({ createdAt: 1 }).lean(),
    ]);
    res.json({
      ...payments.publicView(payment),
      attempts: attempts.map((a) => ({
        attemptNumber: a.attemptNumber,
        status: a.status,
        method: a.method,
        amount: a.amount,
        errorDescription: a.errorDescription,
        createdAt: a.createdAt,
      })),
      refunds: refundList.map(refunds.publicView),
    });
  })
);

module.exports = { router, webhookRouter };
