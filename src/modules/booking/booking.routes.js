const express = require('express');
const router = express.Router();
const Booking = require('./booking.model');
const Trip = require('../trips/trip.model');
const Agency = require('../trips/agency.model');
const User = require('../users/user.model');
const Referral = require('../users/referral.model');
const { auth } = require('../../shared/middleware/auth');
const idempotency = require('../../shared/middleware/idempotency');
const rateLimit = require('../../shared/middleware/rateLimit');
const mongoose = require('mongoose');
const env = require('../../config/env');
const payments = require('../payments/payments.service');
const notifications = require('../notifications/notifications.service');
const { quote } = require('./pricing');
const { tapeReward, referralReward } = require('./rewards');
const seats = require('./seats');
const { undoRewards } = require('./booking.service');
const { ticketFields } = require('./ticketFields');
const { companionsOf } = require('./passes.service');
const { bookingInput } = require('./bookingInput');

// WhatsApp mode (launch): request → "I've paid" → confirmed. See requests.routes.js.
router.use(require('./requests.routes'));

const HOLD_SEC = 600; // HLD: seat hold SET NX EX 600

// POST /api/bookings — Create a booking
router.post('/', auth, rateLimit({ name: 'booking', max: 20 }), idempotency(), async (req, res, next) => {
  try {
    const { checkIn, paymentMethod, referralPointsUsed, pay, occupancy } = req.body;
    // pay: true -> HLD flow (pending + Razorpay order, confirmed by webhook).
    // Without it the legacy instant-confirm flow runs. Razorpay mode only:
    // in WhatsApp mode requests.routes.js answers POST / first.
    const payFlow = pay === true;
    const input = await bookingInput(req.user, req.body);
    const { trip, start, end, referrer, fromPost } = input;
    const numAdults = input.adults;
    const numChildren = input.children;

    const price = quote(trip, {
      occupancy,
      adults: numAdults,
      pointsAvailable: req.user.referralPoints || 0,
      pointsRequested: parseInt(referralPointsUsed, 10) || 0,
    });
    const pointsDiscount = price.pointsDiscount;

    const booking = new Booking({
      user: req.user._id,
      trip: trip._id,
      agency: trip.agency._id,
      agencyCode: await Agency.codeFor(trip.agency),
      checkIn: start,
      checkOut: end,
      adults: numAdults,
      children: numChildren,
      totalAmount: price.totalAmount,
      occupancy: price.occupancy,
      taxAmount: price.taxAmount,
      discount: pointsDiscount,
      platformFee: price.platformFee,
      platformFeePercent: price.platformFeePercent,
      paymentMethod: paymentMethod || 'upi',
      referralPointsUsed: pointsDiscount,
      // Becomes 'completed' automatically the day the trip ends (maintenance job).
      status: payFlow ? 'pending' : 'confirmed',
      holdExpiresAt: payFlow ? new Date(Date.now() + HOLD_SEC * 1000) : undefined,
      referredBy: referrer ? referrer._id : undefined,
      communityPost: fromPost ? fromPost._id : undefined,
      sourceReel: input.sourceReel,
      rewards: {
        tape: tapeReward(price.baseAmount),
        referral: referrer ? referralReward(price.baseAmount) : 0,
      },
    });

    if (payFlow) {
      const held = await payments.holdSeat({ tripId: trip._id, date: checkIn, userId: req.user._id, ttlSec: HOLD_SEC });
      if (!held)
        return res
          .status(409)
          .json({ message: 'You already have a hold on this departure. Finish or cancel that payment first.' });
    }

    // Take the seats (fails with 409 if the batch can't fit everyone).
    Object.assign(booking, await seats.reserve(trip, start, numAdults));
    try {
      await booking.save();
    } catch (err) {
      await seats.release(booking);
      throw err;
    }

    if (payFlow) {
      const order = await payments.createOrderForBooking(booking);
      return res
        .status(201)
        .json({ booking, order, razorpayKeyId: payments.publicKeyId(), holdExpiresAt: booking.holdExpiresAt });
    }

    // Deduct referral points
    if (pointsDiscount > 0) {
      await User.findByIdAndUpdate(req.user._id, {
        $inc: { referralPoints: -pointsDiscount },
      });
    }

    // Update user stats
    await User.findByIdAndUpdate(req.user._id, {
      $inc: { 'stats.trips': 1 },
    });

    // If referred by someone, create referral record and award points
    if (referrer) {
      const pointsEarned = booking.rewards.referral;
      const referral = new Referral({
        creator: referrer._id,
        booking: booking._id,
        pointsEarned,
        percentage: env.rewards.referralPercent,
      });
      await referral.save();

      await User.findByIdAndUpdate(referrer._id, {
        $inc: { referralPoints: pointsEarned, 'stats.bookingsInspired': 1 },
      });
    }

    notifications.record({ user: req.user._id, type: 'booking', text: trip.name || trip.title || 'your trip' });
    // Tell the agency owner (agency dashboard / inbox).
    if (trip.agency.owner) {
      notifications.record({
        user: trip.agency.owner,
        actor: req.user._id,
        type: 'new_booking',
        text: trip.name || 'a trip',
      });
    }

    const populatedBooking = await Booking.findById(booking._id)
      .populate({ path: 'trip', populate: { path: 'region', select: 'name' } })
      .populate('agency', 'name location code');

    res.status(201).json(populatedBooking);
  } catch (error) {
    next(error);
  }
});

// POST /api/bookings/:id/demo-complete — DEMO ONLY (off in production):
// ends one of your trips now so the "post a tape" flow can be shown.
router.post('/:id/demo-complete', auth, async (req, res, next) => {
  try {
    if (!env.demoTools) return res.status(404).json({ message: 'Not found' });
    const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id });
    if (!booking) return res.status(404).json({ message: 'Booking not found' });
    if (!['confirmed', 'completed'].includes(booking.status)) {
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
    const STATUSES = ['requested', 'pending', 'confirmed', 'completed', 'cancelled', 'expired', 'disputed'];
    if (typeof status === 'string' && STATUSES.includes(status)) {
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

// PATCH /api/bookings/:id/cancel — Cancel a booking
router.patch('/:id/cancel', auth, async (req, res, next) => {
  try {
    const booking = await Booking.findOne({ _id: req.params.id, user: req.user._id });
    if (!booking) {
      return res.status(404).json({ message: 'Booking not found' });
    }

    if (booking.status === 'cancelled') {
      return res.status(400).json({ message: 'Booking already cancelled' });
    }
    if (booking.status === 'expired') {
      return res.status(409).json({ code: 'REQUEST_EXPIRED', message: 'This request already expired' });
    }
    // Once the trip has started it can't be cancelled in the app (protects
    // agencies and the tape rewards earned from finished trips).
    if (booking.status === 'completed' || (booking.checkIn && booking.checkIn.getTime() <= Date.now())) {
      return res.status(409).json({
        code: 'TRIP_STARTED',
        message: 'This trip has already started, so it can’t be cancelled here. Contact support for help.',
      });
    }

    const wasConfirmed = booking.status === 'confirmed';
    booking.status = 'cancelled';
    booking.cancelledBy = 'traveller';
    booking.cancelledAt = new Date();
    await booking.save();
    await seats.release(booking);
    await undoRewards(booking, { wasConfirmed });

    // Refund referral points if used
    if (booking.referralPointsUsed > 0) {
      await User.findByIdAndUpdate(req.user._id, {
        $inc: { referralPoints: booking.referralPointsUsed },
      });
    }

    // Tell the agency: those seats are free again.
    const trip = await Trip.findById(booking.trip).select('name agency').populate('agency', 'owner name').lean();
    if (trip?.agency?.owner) {
      notifications.record({
        user: trip.agency.owner,
        actor: req.user._id,
        type: 'traveller_cancelled',
        text: trip.name || 'a trip',
      });
    }

    // WhatsApp bookings: the money is between the traveller and the agency.
    const message =
      booking.payment?.provider === 'razorpay'
        ? 'Booking cancelled'
        : `Booking cancelled. Refunds are handled directly by ${trip?.agency?.name || 'the agency'}.`;
    res.json({ message, booking });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
