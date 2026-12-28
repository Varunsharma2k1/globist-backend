/**
 * Booking through WhatsApp (BOOKING_MODE=whatsapp), under /api/bookings:
 *
 *   POST /                      { tripId, checkIn, adults, children, occupancy,
 *                                 communityPostId?, sourceReel? }
 *                               → 201 { booking, whatsappUrl } (200 + existing: true
 *                                 when this departure already has your open request)
 *   GET  /:id/whatsapp          → { whatsappUrl } (your request, to reopen the chat)
 *   POST /:id/mark-paid         { proofKey? } "I've paid" → booking (confirmed)
 *   GET  /:id/payment-proof     → { url } expiring link to your screenshot
 *   POST /:id/check-in          { lat, lng, mocked? } trip-day check-in (booker or companion)
 *
 * In razorpay mode POST / falls through to the in-app payment flow.
 */
const express = require('express');
const env = require('../../config/env');
const { auth } = require('../../shared/middleware/auth');
const idempotency = require('../../shared/middleware/idempotency');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const requests = require('./requests.service');
const review = require('./requests.review');
const checkin = require('./checkin.service');

const router = express.Router();

router.post(
  '/',
  auth,
  (req, res, next) => (env.booking.mode === 'whatsapp' ? next() : next('router')),
  rateLimit({ name: 'booking-request', max: 20 }),
  idempotency(),
  asyncHandler(async (req, res) => {
    const out = await requests.createRequest(req.user, req.body || {});
    res.status(out.existing ? 200 : 201).json(out);
  })
);

router.get(
  '/:id/whatsapp',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await requests.linkFor(req.user, req.params.id));
  })
);

router.post(
  '/:id/mark-paid',
  auth,
  rateLimit({ name: 'booking-mark-paid', max: 30 }),
  asyncHandler(async (req, res) => {
    res.json({ booking: await requests.markPaid(req.user, req.params.id, { proofKey: req.body?.proofKey }) });
  })
);

// Trip-day check-in (booker or companion): { lat, lng, mocked? } -> { checkin: { at, passed } }
router.post(
  '/:id/check-in',
  auth,
  rateLimit({ name: 'booking-checkin', max: 20 }),
  asyncHandler(async (req, res) => {
    const { lat, lng, mocked } = req.body || {};
    res.json(await checkin.checkIn(req.user, req.params.id, { lat, lng, mocked }));
  })
);

router.get(
  '/:id/payment-proof',
  auth,
  asyncHandler(async (req, res) => {
    res.json(await review.proofLink(req.user, req.params.id));
  })
);

module.exports = router;
