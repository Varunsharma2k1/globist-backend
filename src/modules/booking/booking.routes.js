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
const { isPublicTrip, isPublicAgency } = require('../trips/trips.service');
const { quote } = require('./pricing');
const { tapeReward, referralReward } = require('./rewards');
const joinTrip = require('../communities/communities.joinTrip');
const seats = require('./seats');
const { undoRewards } = require('./booking.service');
const { ticketFields } = require('./ticketFields');
const { companionsOf } = require('./passes.service');

const HOLD_SEC = 600; // HLD: seat hold SET NX EX 600

// POST /api/bookings — Create a booking
router.post('/', auth, rateLimit({ name: 'booking', max: 20 }), idempotency(), async (req, res, next) => {
  try {
    const {
      tripId,
      checkIn,
      adults,
      children,
      paymentMethod,
      referralPointsUsed,
      referredBy,
      pay,
      occupancy,
      communityPostId,
    } = req.body;
    // pay: true -> HLD flow (pending + Razorpay order, confirmed by webhook).
    // Without it the legacy instant-confirm flow runs, so today's app keeps working.
    const payFlow = pay === true;

    if (!mongoose.isValidObjectId(tripId)) {
      return res.status(404).json({ message: 'This trip is not available for booking yet' });
    }
    const trip = await Trip.findById(tripId).populate('agency');
    if (!trip || !trip.agency) {
      return res.status(404).json({ message: 'Trip not found' });
    }
    if (!isPublicTrip(trip) || !isPublicAgency(trip.agency)) {
      return res.status(409).json({ code: 'TRIP_NOT_BOOKABLE', message: 'This trip isn’t taking bookings right now' });
    }
    if (trip.agency.owner && String(trip.agency.owner) === String(req.user._id)) {
      return res.status(400).json({ message: 'You can’t book your own trip' });
    }

    // Dates: the departure must be a real date; the return is computed from
    // the trip's length (the client's value is ignored).
    const start = new Date(checkIn);
    if (Number.isNaN(start.getTime())) {
      return res.status(400).json({ message: 'Pick a valid departure date' });
    }
    let end = new Date(start);
    end.setDate(end.getDate() + Math.max(1, Number(trip.duration) || 1));
    // Trips with set departure batches can only be booked on one of them.
    if (trip.departures?.length) {
      const day = start.toISOString().slice(0, 10);
      const batch = trip.departures.find((b) => b.start.toISOString().slice(0, 10) === day);
      if (!batch) return res.status(400).json({ message: 'Pick one of the trip’s departure dates' });
      if (batch.status === 'sold_out' || batch.seatsLeft === 0) {
        return res.status(409).json({ code: 'SOLD_OUT', message: 'This departure is sold out. Pick another date.' });
      }
      end = batch.end;
    }

    // Booked from a community "Join my trip" post for this trip and date: its
    // author is the referrer (whatever the app sent), and the post counts the join.
    const fromPost = communityPostId
      ? await joinTrip.postForBooking(communityPostId, { tripId: trip._id, checkIn: start, userId: req.user._id })
      : null;
    const referrerId = fromPost ? fromPost.user : referredBy;
    // A referral counts only if it names a real, different user.
    const referrer =
      referrerId && mongoose.isValidObjectId(referrerId) && String(referrerId) !== String(req.user._id)
        ? await User.exists({ _id: referrerId })
        : null;

    // Trips priced by room sharing must name one of their options, so the
    // traveller is never charged a different rate than the one they picked.
    const offered = (trip.occupancyPricing || []).map((o) => o.occupancy);
    if (offered.length && !offered.includes(occupancy)) {
      return res.status(400).json({ code: 'PICK_OCCUPANCY', message: 'Pick a room sharing option for this trip' });
    }

    const numAdults = Math.min(Math.max(parseInt(adults, 10) || 1, 1), 20);
    const numChildren = Math.min(Math.max(parseInt(children, 10) || 0, 0), 20);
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
    const trip = await Trip.findById(booking.trip).select('name agency').populate('agency', 'owner').lean();
    if (trip?.agency?.owner) {
      notifications.record({
        user: trip.agency.owner,
        actor: req.user._id,
        type: 'traveller_cancelled',
        text: trip.name || 'a trip',
      });
    }

    res.json({ message: 'Booking cancelled', booking });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
