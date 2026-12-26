/**
 * Making a trip booking (POST /api/bookings), and the payment preview for one
 * (POST /api/bookings/quote).
 *
 * Paid online (TRIPS_PAY_ONLINE, or `pay: true` while testing):
 *   1. price and payment terms worked out here (never taken from the app)
 *   2. referral points taken (guarded: two bookings can't spend the same points)
 *   3. seats taken with one atomic conditional update (no overselling)
 *   4. the booking saved as 'pending' with a hold (holdExpiresAt) and its
 *      immutable payment terms (paymentPlan)
 *   5. the first payment opened: the app gets `checkout` and pays
 *   Confirmed only when the money is captured (tripPayments.applyPayment).
 *
 * Otherwise (today's app): confirmed at once with nothing charged online.
 *
 * Idempotency: the Idempotency-Key header (or `clientKey`) is stored on the
 * booking under a unique index, so a retried request returns the first
 * booking instead of making a second. A traveller can hold only one unpaid
 * booking per departure (another unique index).
 */
const mongoose = require('mongoose');
const env = require('../../config/env');
const { HttpError } = require('../../shared/http');
const Booking = require('./booking.model');
const Trip = require('../trips/trip.model');
const Agency = require('../trips/agency.model');
const User = require('../users/user.model');
const { isPublicTrip, isPublicAgency } = require('../trips/trips.service');
const { quote } = require('./pricing');
const { tapeReward, referralReward } = require('./rewards');
const joinTrip = require('../communities/communities.joinTrip');
const seats = require('./seats');
const policy = require('./tripPaymentPolicy');
const tripPayments = require('./tripPayments');

const holdMs = () => env.payments.holdMinutes * 60000;

/** The trip, departure and seat count of a request, checked. Shared by booking and quoting. */
async function resolveRequest(user, body) {
  const { tripId, checkIn, adults, children, occupancy } = body;
  if (!mongoose.isValidObjectId(tripId)) throw new HttpError(404, 'This trip is not available for booking yet');
  const trip = await Trip.findById(tripId).populate('agency');
  if (!trip || !trip.agency) throw new HttpError(404, 'Trip not found');
  if (!isPublicTrip(trip) || !isPublicAgency(trip.agency)) {
    throw new HttpError(409, 'This trip isn’t taking bookings right now', 'TRIP_NOT_BOOKABLE');
  }
  if (trip.agency.owner && String(trip.agency.owner) === String(user._id)) {
    throw new HttpError(400, 'You can’t book your own trip');
  }
  // Dates: the departure must be a real date; the return is computed from
  // the trip's length (the client's value is ignored).
  const start = new Date(checkIn);
  if (Number.isNaN(start.getTime())) throw new HttpError(400, 'Pick a valid departure date');
  let end = new Date(start);
  end.setDate(end.getDate() + Math.max(1, Number(trip.duration) || 1));
  // Trips with set departure batches can only be booked on one of them.
  if (trip.departures?.length) {
    const day = start.toISOString().slice(0, 10);
    const batch = trip.departures.find((b) => b.start.toISOString().slice(0, 10) === day);
    if (!batch) throw new HttpError(400, 'Pick one of the trip’s departure dates');
    if (batch.status === 'sold_out' || batch.seatsLeft === 0) {
      throw new HttpError(409, 'This departure is sold out. Pick another date.', 'SOLD_OUT');
    }
    end = batch.end;
  }
  // Trips priced by room sharing must name one of their options, so the
  // traveller is never charged a different rate than the one they picked.
  const offered = (trip.occupancyPricing || []).map((o) => o.occupancy);
  if (offered.length && !offered.includes(occupancy)) {
    throw new HttpError(400, 'Pick a room sharing option for this trip', 'PICK_OCCUPANCY');
  }
  const numAdults = Math.min(Math.max(parseInt(adults, 10) || 1, 1), 20);
  const numChildren = Math.min(Math.max(parseInt(children, 10) || 0, 0), 20);
  return { trip, start, end, numAdults, numChildren };
}

const payOnline = (body) => env.payments.tripsOnline || body.pay === true;

/** POST /api/bookings/quote: what booking this would cost, and the payment options. */
async function previewPayment(user, body = {}) {
  const { trip, start, numAdults } = await resolveRequest(user, body);
  const price = quote(trip, {
    occupancy: body.occupancy,
    adults: numAdults,
    pointsAvailable: user.referralPoints || 0,
    pointsRequested: parseInt(body.referralPointsUsed, 10) || 0,
  });
  let q;
  try {
    q = tripPayments.quoteFor(trip, {
      departure: start,
      occupancy: price.occupancy,
      adults: numAdults,
      discountRupees: price.pointsDiscount,
    });
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  return { online: payOnline(body), currency: 'INR', ...q };
}

/** The booking as the app gets it: populated, with `checkout` while it awaits payment. */
async function present(bookingId, user) {
  const booking = await Booking.findById(bookingId)
    .populate({ path: 'trip', populate: { path: 'region', select: 'name' } })
    .populate('agency', 'name location code');
  const out = booking.toJSON();
  if (booking.status !== 'pending') return out;
  try {
    out.checkout = await tripPayments.checkoutInitial(booking, user);
  } catch (err) {
    if (err.status && err.status < 500 && err.status !== 503) throw err;
    // Gateway down: the seats stay held; POST /bookings/:id/checkout tries again.
    out.checkout = null;
    out.checkoutError = 'GATEWAY_UNAVAILABLE';
  }
  return out;
}

const dupOf = (err, index) => err?.code === 11000 && String(err.message).includes(index);

/** POST /api/bookings. Returns { booking, replay } (replay: the same request was made before). */
async function createBooking(user, body = {}, { clientKey } = {}) {
  const key = typeof clientKey === 'string' && clientKey ? clientKey.slice(0, 100) : undefined;
  if (key) {
    const existing = await Booking.findOne({ user: user._id, clientKey: key }).select('_id');
    if (existing) return { booking: await present(existing._id, user), replay: true };
  }
  const { trip, start, end, numAdults, numChildren } = await resolveRequest(user, body);
  const online = payOnline(body);

  // Booked from a community "Join my trip" post for this trip and date: its
  // author is the referrer (whatever the app sent), and the post counts the join.
  const fromPost = body.communityPostId
    ? await joinTrip.postForBooking(body.communityPostId, { tripId: trip._id, checkIn: start, userId: user._id })
    : null;
  const referrerId = fromPost ? fromPost.user : body.referredBy;
  // A referral counts only if it names a real, different user.
  const referrer =
    referrerId && mongoose.isValidObjectId(referrerId) && String(referrerId) !== String(user._id)
      ? await User.exists({ _id: referrerId })
      : null;

  const price = quote(trip, {
    occupancy: body.occupancy,
    adults: numAdults,
    pointsAvailable: user.referralPoints || 0,
    pointsRequested: parseInt(body.referralPointsUsed, 10) || 0,
  });
  const pointsDiscount = price.pointsDiscount;

  let plan;
  if (online) {
    let q;
    try {
      q = tripPayments.quoteFor(trip, {
        departure: start,
        occupancy: price.occupancy,
        adults: numAdults,
        discountRupees: pointsDiscount,
      });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const option = body.paymentOption === 'minimum' ? 'minimum' : 'full';
    if (policy.amountDueNow(q, option) === null) {
      throw new HttpError(
        400,
        'Paying part now isn’t available for this departure. Pay in full.',
        'PAYMENT_OPTION_UNAVAILABLE'
      );
    }
    plan = tripPayments.planFor(trip, q, option);
  }

  // Points first, guarded: two bookings at once can't spend the same points.
  if (pointsDiscount > 0) {
    const took = await User.updateOne(
      { _id: user._id, referralPoints: { $gte: pointsDiscount } },
      { $inc: { referralPoints: -pointsDiscount } }
    );
    if (!took.modifiedCount)
      throw new HttpError(409, 'Your points balance changed. Check it and try again.', 'POINTS_CHANGED');
  }
  const givePointsBack = () =>
    pointsDiscount > 0 ? User.updateOne({ _id: user._id }, { $inc: { referralPoints: pointsDiscount } }) : null;

  // Take the seats (fails with 409 if the batch can't fit everyone).
  let held;
  try {
    held = await seats.reserve(trip, start, numAdults);
  } catch (err) {
    await givePointsBack();
    throw err;
  }

  const waitsForPayment = Boolean(plan && plan.dueNowPaise > 0);
  const booking = new Booking({
    user: user._id,
    trip: trip._id,
    agency: trip.agency._id,
    agencyCode: await Agency.codeFor(trip.agency),
    checkIn: start,
    checkOut: end,
    adults: numAdults,
    children: numChildren,
    // Paid online, the stored rupee amounts are exactly what's charged (from the paise plan).
    totalAmount: plan ? plan.payablePaise / 100 : price.totalAmount,
    taxAmount: plan ? (plan.policy.quote.perSeat.tax * numAdults) / 100 : price.taxAmount,
    platformFee: plan ? (plan.policy.quote.perSeat.fee * numAdults) / 100 : price.platformFee,
    occupancy: price.occupancy,
    discount: pointsDiscount,
    platformFeePercent: price.platformFeePercent,
    paymentMethod: body.paymentMethod || 'upi',
    referralPointsUsed: pointsDiscount,
    // Becomes 'completed' automatically the day the trip ends (maintenance job).
    status: waitsForPayment ? 'pending' : 'confirmed',
    holdExpiresAt: waitsForPayment ? new Date(Date.now() + holdMs()) : undefined,
    paymentPlan: plan,
    payment: plan ? { provider: 'razorpay', status: waitsForPayment ? 'created' : 'paid' } : undefined,
    clientKey: key,
    referredBy: referrer ? referrer._id : undefined,
    communityPost: fromPost ? fromPost._id : undefined,
    rewards: {
      tape: tapeReward(price.baseAmount),
      referral: referrer ? referralReward(price.baseAmount) : 0,
    },
    ...held,
  });
  try {
    await booking.save();
  } catch (err) {
    await seats.giveBack(trip._id, held.departureStart, held.seatsReserved);
    await givePointsBack();
    if (dupOf(err, 'client_key_unique')) {
      const first = await Booking.findOne({ user: user._id, clientKey: key }).select('_id');
      return { booking: await present(first._id, user), replay: true };
    }
    if (dupOf(err, 'one_pending_hold')) {
      throw new HttpError(
        409,
        'You already have a hold on this departure. Finish or cancel that payment first.',
        'HOLD_EXISTS'
      );
    }
    throw err;
  }
  if (booking.status === 'confirmed') await tripPayments.onConfirmed(booking);
  return { booking: await present(booking._id, user), replay: false };
}

module.exports = { createBooking, previewPayment };
