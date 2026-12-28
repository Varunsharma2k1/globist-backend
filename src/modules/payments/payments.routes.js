const express = require('express');
const env = require('../../config/env');
const { auth } = require('../../shared/middleware/auth');
const { asyncHandler, HttpError } = require('../../shared/http');
const Booking = require('../booking/booking.model');
const razorpay = require('../../integrations/razorpay');
const payments = require('./payments.service');
const stayPayments = require('../stays/stays.payments');

/** Trip bookings and stay bookings both pay through Razorpay; route each order to its owner. */
const confirmAny = async (orderId, paymentId) =>
  (await stayPayments.ownsOrder(orderId))
    ? stayPayments.confirmByOrder(orderId, paymentId)
    : payments.confirmByOrder(orderId, paymentId);
const failAny = async (orderId) =>
  (await stayPayments.ownsOrder(orderId)) ? stayPayments.failByOrder(orderId) : payments.failByOrder(orderId);
const logger = require('../../infra/logger');

/**
 * Webhook router: mounted BEFORE express.json() with a raw body, because
 * the HMAC is computed over the exact bytes Razorpay sent.
 */
const webhookRouter = express.Router();
webhookRouter.post(
  '/webhook',
  express.raw({ type: '*/*', limit: '1mb' }),
  asyncHandler(async (req, res) => {
    if (!razorpay.verifyWebhook(req.body, req.headers['x-razorpay-signature'])) {
      return res.status(400).json({ message: 'Invalid signature' });
    }
    const event = JSON.parse(req.body.toString('utf8'));
    const entity = event.payload?.payment?.entity;
    const refund = event.payload?.refund?.entity;
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      await confirmAny(entity?.order_id || event.payload?.order?.entity?.id, entity?.id);
    } else if (event.event === 'payment.failed' && entity?.order_id) {
      await failAny(entity.order_id);
    } else if ((event.event === 'refund.processed' || event.event === 'refund.failed') && refund?.id) {
      await stayPayments.onRefundEvent(refund.id, event.event === 'refund.processed');
    } else {
      logger.debug('razorpay webhook ignored', { event: event.event });
    }
    res.json({ ok: true }); // 2xx so Razorpay stops retrying
  })
);

const router = express.Router();

// WhatsApp booking mode: travellers pay the agency directly, never in the app.
const inAppPaymentsOnly = (req, res, next) =>
  env.booking.mode === 'razorpay'
    ? next()
    : next(new HttpError(409, 'Payments happen with the agency directly', 'NO_IN_APP_PAYMENTS'));

// POST /api/payments/verify — Checkout success callback from the app.
router.post(
  '/verify',
  auth,
  inAppPaymentsOnly,
  asyncHandler(async (req, res) => {
    const { orderId, paymentId, signature } = req.body || {};
    if (!razorpay.verifyCheckout({ orderId, paymentId, signature }))
      throw new HttpError(400, 'Payment verification failed');
    if (await stayPayments.ownsOrder(orderId, req.user._id)) {
      return res.json({ booking: (await stayPayments.confirmByOrder(orderId, paymentId)).booking });
    }
    const owned = await Booking.exists({ 'payment.orderId': orderId, user: req.user._id });
    if (!owned) throw new HttpError(404, 'Booking not found');
    const { booking } = await payments.confirmByOrder(orderId, paymentId);
    res.json({ booking });
  })
);

// GET /api/payments/config — what the app's checkout needs. Public: no secrets
// here (the key id is the publishable one). The app asks this rather than
// hard-coding anything, so turning payments on is a server setting.
router.get('/config', (req, res) => {
  res.json({
    gateway: env.features.razorpay ? 'razorpay' : 'mock',
    keyId: razorpay.publicKeyId(),
    currency: 'INR',
    bookingMode: env.booking.mode, // 'whatsapp' | 'razorpay'
    stays: { online: stayPayments.online(), holdMinutes: env.payments.holdMinutes },
  });
});

// POST /api/payments/mock/confirm { bookingId, kind?: 'stay' } — no Razorpay keys:
// "the traveller paid". Your computer and the staging server only; never the
// real production server.
router.post(
  '/mock/confirm',
  auth,
  inAppPaymentsOnly,
  asyncHandler(async (req, res) => {
    if (env.features.razorpay || (env.isProd && !env.isStaging)) throw new HttpError(404, 'Not found');
    if (req.body?.kind === 'stay') {
      const { StayBooking } = require('../stays/stay.models');
      const sb = await StayBooking.findOne({ _id: String(req.body.bookingId || ''), user: req.user._id })
        .select('payment')
        .lean()
        .catch(() => null);
      if (!sb?.payment?.orderId) throw new HttpError(404, 'Booking not found');
      return res.json(await stayPayments.confirmByOrder(sb.payment.orderId, `pay_mock_${Date.now()}`));
    }
    const booking = await Booking.findOne({ _id: req.body?.bookingId, user: req.user._id });
    if (!booking?.payment?.orderId) throw new HttpError(404, 'Booking not found');
    const out = await payments.confirmByOrder(booking.payment.orderId, `pay_mock_${Date.now()}`);
    res.json(out);
  })
);

module.exports = { router, webhookRouter };
