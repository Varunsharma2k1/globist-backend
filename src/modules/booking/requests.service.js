/**
 * Booking through WhatsApp (BOOKING_MODE=whatsapp): TripTape never takes the
 * money, it only records the booking.
 *
 *   requested ──("I've paid")──▶ confirmed ──(trip ends)──▶ completed
 *     ├─(hold runs out unpaid)──▶ expired
 *     └─(cancelled)──▶ cancelled
 *   confirmed ──(agency objects)──▶ disputed ──(admin)──▶ confirmed | cancelled
 *
 * The agency's number never leaves the server except inside the ready-made
 * wa.me link, and only to the traveller who made the request.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const env = require('../../config/env');
const Booking = require('./booking.model');
const Agency = require('../trips/agency.model');
const User = require('../users/user.model');
const seats = require('./seats');
const { quote } = require('./pricing');
const { tapeReward, referralReward } = require('./rewards');
const { bookingInput } = require('./bookingInput');
const storage = require('../../infra/storage');
const notifications = require('../notifications/notifications.service');
const { HttpError } = require('../../shared/http');

const CODE_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O, 1/I: easy to read out
const PROOF_KEY = /^payproof\/([a-f0-9]{24})\/[a-f0-9]{24}\.(jpg|png|webp)$/;

/** "TT-7K2Q9M": 6 characters, ~1 billion codes (unique index; retried on a clash). */
const newCode = () =>
  `TT-${Array.from(crypto.randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('')}`;

const fmtDay = (d) =>
  new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

/** Can this agency take bookings? Approved page + a verified business phone. */
function canTakeBookings(agency) {
  return Boolean(agency?.isVerified && agency.phoneVerified && agency.phone);
}

/** The ready-made WhatsApp link for a booking (needs agency with +phone, and trip name). */
function whatsappUrl(booking, { agency, tripName }) {
  const people = (booking.adults || 0) + (booking.children || 0);
  const text =
    `Hi ${agency.name}, I found you on TripTape 👋\n` +
    `${tripName} · ${fmtDay(booking.checkIn)} · ${people} ${people === 1 ? 'person' : 'people'} · Ref ${booking.code}`;
  return `https://wa.me/${String(agency.phone).replace(/[^\d]/g, '')}?text=${encodeURIComponent(text)}`;
}

const populated = (id) =>
  Booking.findById(id)
    .populate({ path: 'trip', populate: { path: 'region', select: 'name' } })
    .populate('agency', 'name location code isVerified');

/**
 * Creates a booking request (or returns the traveller's open one for the
 * same departure). Seats are held until they say they paid, or the hold ends.
 * → { booking, whatsappUrl, existing }
 */
async function createRequest(user, body) {
  const input = await bookingInput(user, body, { withPhone: true });
  const { trip, start } = input;
  if (!canTakeBookings(trip.agency)) {
    throw new HttpError(409, 'Bookings open soon for this trip', 'BOOKINGS_NOT_OPEN');
  }
  const link = (b) => whatsappUrl(b, { agency: trip.agency, tripName: trip.name });

  // Already asked for this departure: same request back (no second hold).
  const open = await Booking.findOne({ user: user._id, trip: trip._id, checkIn: start, status: 'requested' });
  if (open) return { booking: await populated(open._id), whatsappUrl: link(open), existing: true };
  const openCount = await Booking.countDocuments({ user: user._id, status: 'requested' });
  if (openCount >= env.booking.maxOpenRequests) {
    throw new HttpError(
      409,
      `You have ${openCount} bookings waiting for payment. Finish or cancel one first.`,
      'TOO_MANY_OPEN_REQUESTS'
    );
  }

  // The agency's own price (their GST included). No TripTape fee and no
  // points discount here: the money goes straight to the agency.
  const price = quote(trip, { occupancy: input.occupancy, adults: input.adults });
  const totalAmount = price.baseAmount + price.taxAmount;
  const booking = new Booking({
    user: user._id,
    trip: trip._id,
    agency: trip.agency._id,
    agencyCode: await Agency.codeFor(trip.agency),
    checkIn: start,
    checkOut: input.end,
    adults: input.adults,
    children: input.children,
    occupancy: price.occupancy,
    totalAmount,
    taxAmount: price.taxAmount,
    status: 'requested',
    payment: { provider: 'none' },
    holdExpiresAt: new Date(Date.now() + env.booking.requestHoldHours * 3600 * 1000),
    referredBy: input.referrer ? input.referrer._id : undefined,
    referralStatus: input.referrer ? 'pending' : undefined, // points once the trip completes
    communityPost: input.fromPost ? input.fromPost._id : undefined,
    sourceReel: input.sourceReel,
    // Points are worked out later (server only), when the trip has really happened.
    rewards: {
      tape: tapeReward(price.baseAmount),
      referral: input.referrer ? referralReward(price.baseAmount) : 0,
    },
  });

  Object.assign(booking, await seats.reserve(trip, start, input.adults)); // 409 if it can't fit everyone
  try {
    for (let tries = 0; ; tries += 1) {
      booking.code = newCode();
      try {
        await booking.save();
        break;
      } catch (err) {
        const codeClash = err.code === 11000 && err.keyPattern?.code;
        if (!codeClash || tries >= 4) throw err;
      }
    }
  } catch (err) {
    await seats.release(booking);
    // Two taps at once: the other one won; hand back that request.
    if (err.code === 11000 && err.keyPattern?.trip) {
      const won = await Booking.findOne({ user: user._id, trip: trip._id, checkIn: start, status: 'requested' });
      if (won) return { booking: await populated(won._id), whatsappUrl: link(won), existing: true };
    }
    throw err;
  }
  return { booking: await populated(booking._id), whatsappUrl: link(booking), existing: false };
}

/** The booker's own request → its WhatsApp link again ("Open WhatsApp" later). */
async function linkFor(user, bookingId) {
  const booking = await mine(user, bookingId);
  if (!['requested', 'confirmed'].includes(booking.status)) {
    throw new HttpError(409, 'This booking is closed', 'BOOKING_CLOSED');
  }
  const agency = await Agency.findById(booking.agency).select('+phone name').lean();
  const trip = await mongoose.model('Trip').findById(booking.trip).select('name').lean();
  if (!agency?.phone) throw new HttpError(409, 'This agency can’t be reached on WhatsApp yet', 'NO_WHATSAPP');
  return { whatsappUrl: whatsappUrl(booking, { agency, tripName: trip?.name || 'your trip' }) };
}

async function mine(user, bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) throw new HttpError(404, 'Booking not found');
  const booking = await Booking.findOne({ _id: bookingId, user: user._id });
  if (!booking) throw new HttpError(404, 'Booking not found');
  return booking;
}

/**
 * "I've paid": the booker says the agency has their money. Optional
 * screenshot (a private upload of their own). Silence from the agency = OK;
 * they're told and can object ("not my customer").
 */
async function markPaid(user, bookingId, { proofKey } = {}) {
  const booking = await mine(user, bookingId);
  if (booking.status === 'confirmed') return populated(booking._id); // safe to repeat
  if (booking.status !== 'requested') throw new HttpError(409, 'This booking can’t be marked as paid', 'NOT_REQUESTED');
  if (booking.holdExpiresAt && booking.holdExpiresAt < new Date()) {
    await expireOne(booking);
    throw new HttpError(409, 'This request expired. Book again to hold your seats.', 'REQUEST_EXPIRED');
  }
  let proof;
  if (proofKey !== undefined && proofKey !== null && proofKey !== '') {
    const m = PROOF_KEY.exec(typeof proofKey === 'string' ? proofKey : '');
    if (!m || m[1] !== String(user._id)) throw new HttpError(400, 'Add the screenshot from the app', 'BAD_PROOF');
    if (!(await storage.exists({ key: proofKey, bucket: 'raw' }))) {
      throw new HttpError(400, 'The screenshot did not finish uploading. Try again.', 'PROOF_NOT_UPLOADED');
    }
    proof = { key: proofKey, uploadedAt: new Date() };
  }
  // Atomic: a double tap confirms (and counts) once.
  const done = await Booking.findOneAndUpdate(
    { _id: booking._id, user: user._id, status: 'requested' },
    {
      $set: { status: 'confirmed', confirmedBy: 'traveller', confirmedAt: new Date(), ...(proof ? { paymentProof: proof } : {}) },
      $unset: { holdExpiresAt: 1 },
    },
    { returnDocument: 'after' }
  );
  if (!done) return populated(booking._id);
  await User.updateOne({ _id: user._id }, { $inc: { 'stats.trips': 1 } });

  const agency = await Agency.findById(done.agency).select('owner').lean();
  if (agency?.owner) {
    const trip = await mongoose.model('Trip').findById(done.trip).select('name').lean();
    notifications.record({
      user: agency.owner,
      actor: user._id,
      type: 'booking_paid',
      booking: done._id,
      text: `${trip?.name || 'a trip'}, ${fmtDay(done.checkIn)}`,
    });
  }
  return populated(done._id);
}

/** One request whose hold ran out: expired, seats back. Once only. */
async function expireOne(booking) {
  const res = await Booking.updateOne(
    { _id: booking._id, status: 'requested' },
    { $set: { status: 'expired' }, $unset: { holdExpiresAt: 1 } }
  );
  if (res.modifiedCount) await seats.release(booking);
  return res.modifiedCount;
}

/** Maintenance job (every minute): unpaid requests past their hold expire. */
async function expireRequests(now = new Date()) {
  const stale = await Booking.find({ status: 'requested', holdExpiresAt: { $lt: now } })
    .select('trip departureStart seatsReserved')
    .limit(200);
  let n = 0;
  for (const b of stale) n += await expireOne(b); // eslint-disable-line no-await-in-loop
  return n;
}

module.exports = {
  canTakeBookings,
  createRequest,
  linkFor,
  markPaid,
  expireRequests,
  whatsappUrl,
  fmtDay,
  newCode,
};
