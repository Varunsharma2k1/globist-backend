const express = require('express');
const router = express.Router();
const Booking = require('./booking.model');
const { auth } = require('../../shared/middleware/auth');
const idempotency = require('../../shared/middleware/idempotency');
const rateLimit = require('../../shared/middleware/rateLimit');
const { asyncHandler } = require('../../shared/http');
const mongoose = require('mongoose');
const env = require('../../config/env');
const { ticketFields } = require('./ticketFields');
const { companionsOf } = require('./passes.service');
const { createBooking, previewPayment } = require('./booking.create');
const tripPayments = require('./tripPayments');

/**
 * /api/bookings — trip bookings (payments: docs/payment-system.md).
 *
 *   POST  /                    book; paid online -> 'pending' + `checkout` (Idempotency-Key header)
 *   POST  /quote               payment options for a trip/date/seats before booking
 *   GET   /                    my bookings
 *   GET   /:id                 one of my bookings
 *   GET   /:id/payments        what's paid, what's left, due date, payments and refunds
 *   POST  /:id/checkout        pay what's due now: the first payment or (part of) the balance
 *   GET   /:id/cancel-quote    what cancelling now would refund
 *   PATCH /:id/cancel          cancel; refund from the booking's own policy snapshot
 */

const keyOf = (req) => req.headers['idempotency-key'] || req.body?.clientKey;

// POST /api/bookings — Create a booking
router.post(
  '/',
  auth,
  rateLimit({ name: 'booking', max: 20 }),
  idempotency(),
  asyncHandler(async (req, res) => {
    const { booking, replay } = await createBooking(req.user, req.body || {}, { clientKey: keyOf(req) });
    res.status(replay ? 200 : 201).json(booking);
  })
);

// POST /api/bookings/quote — the payment options before booking (nothing is held).
router.post(
  '/quote',
  auth,
  rateLimit({ name: 'booking-quote', max: 60 }),
  asyncHandler(async (req, res) => {
    res.json(await previewPayment(req.user, req.body || {}));
  })
);

// POST /api/bookings/:id/demo-complete — DEMO ONLY (off in production):
// ends one of your trips now so the "post a tape" flow can be shown.
router.post('/:id/demo-complete', auth, async (req, res, next) => {
  try {
    if (!env.demoTools) return res.status(404).json({ message: 'Not found' });
    const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id });
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (['cancelled', 'pending'].includes(booking.status)) {
      return res.status(409).json({ message: 'This booking can’t be completed' });
    }
    const day = 24 * 60 * 60 * 1000;
    const nights = Math.max(1, Math.round((booking.checkOut - booking.checkIn) / day) || 1);
    booking.checkOut = new Date(Date.now() - day);
    booking.checkIn = new Date(booking.checkOut.getTime() - nights * day);
    booking.status = 'completed';
    await booking.save();
    res.json({ booking });
  } catch (error) {
    next(error);
  }
});

// GET /api/bookings — the signed-in user's own bookings.
//   No `limit`: the full list (older callers).
//   ?limit=1..50[&before=<bookingId>] -> { items, nextCursor }, newest first.
// Each booking carries the ticket fields My Trips shows (ticketFields.js).
router.get('/', auth, async (req, res, next) => {
  try {
    const { status } = req.query;
    const filter = { user: req.user._id };
    if (typeof status === 'string' && ['pending', 'confirmed', 'completed', 'cancelled'].includes(status)) {
      filter.status = status;
    }
    const paged = req.query.limit !== undefined;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const before = typeof req.query.before === 'string' ? req.query.before : '';
    if (paged && before) {
      if (!mongoose.isValidObjectId(before)) return res.status(400).json({ message: 'Bad cursor' });
      filter._id = { $lt: new mongoose.Types.ObjectId(before) };
    }

    let query = Booking.find(filter)
      .populate({ path: 'trip', populate: { path: 'region', select: 'name' } })
      .populate('agency', 'name location imageType isVerified code')
      .populate('companions.user', 'name avatar')
      .sort({ _id: -1 });
    if (paged) query = query.limit(limit + 1);
    const rows = await query;

    const shape = (b) => ({ ...b.toJSON(), ...ticketFields(b), companions: companionsOf(b) });
    if (!paged) return res.json(rows.map(shape));
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map(shape);
    res.json({ items, nextCursor: more ? String(items[items.length - 1]._id) : null });
  } catch (error) {
    next(error);
  }
});

// GET /api/bookings/:id — Booking detail
router.get('/:id', auth, async (req, res, next) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id })
      .populate({ path: 'trip', populate: { path: 'region', select: 'name' } })
      .populate('agency', 'name location imageType rating code');

    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    res.json(booking);
  } catch (error) {
    next(error);
  }
});

const ownBooking = (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) return null;
  return Booking.findOne({ _id: req.params.id, user: req.user._id });
};

// GET /api/bookings/:id/payments — the money side of one of my bookings.
router.get(
  '/:id/payments',
  auth,
  asyncHandler(async (req, res) => {
    const booking = await ownBooking(req);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    res.json(await tripPayments.paymentSummary(booking));
  })
);

// POST /api/bookings/:id/checkout { amountPaise? } — pay what's due now.
router.post(
  '/:id/checkout',
  auth,
  rateLimit({ name: 'booking-checkout', max: 30 }),
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Booking not found' });
    const { booking, checkout } = await tripPayments.checkout(req.user, req.params.id, {
      amountPaise: req.body?.amountPaise,
      idempotencyKey: req.headers['idempotency-key'],
    });
    res.json({ booking, checkout, summary: await tripPayments.paymentSummary(booking) });
  })
);

// GET /api/bookings/:id/cancel-quote — what cancelling now would refund.
router.get(
  '/:id/cancel-quote',
  auth,
  asyncHandler(async (req, res) => {
    const booking = await ownBooking(req);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    res.json(tripPayments.cancelQuote(booking));
  })
);

// PATCH /api/bookings/:id/cancel { expectRefundPaise? } — Cancel a booking
router.patch(
  '/:id/cancel',
  auth,
  rateLimit({ name: 'booking-cancel', max: 20 }),
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Booking not found' });
    const booking = await tripPayments.cancel(req.params.id, {
      filter: { user: req.user._id },
      by: 'traveller',
      actorId: req.user._id,
      reason: 'traveller',
      expectRefundPaise: req.body?.expectRefundPaise,
    });
    res.json({ message: 'Booking cancelled', booking });
  })
);

module.exports = router;
