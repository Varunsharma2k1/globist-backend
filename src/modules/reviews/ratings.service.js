/**
 * Trip ratings: after a trip ends, the traveller who booked it gives the
 * agency 1–5 stars and an optional note. Everything is checked against the
 * real booking here (never trusted from the client), and the agency's
 * rating / reviewCount are recomputed from all visible ratings each time.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Rating = require('./rating.model');
const Agency = require('../trips/agency.model');
const Booking = require('../booking/booking.model');
const { tripFinished } = require('../booking/booking.service');
const { isPublicAgency } = require('../trips/trips.service');

const notifications = require('../notifications/notifications.service');

const PUBLIC_USER = 'name avatar explorerTier';
const NUDGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // never nag about trips older than this
const NUDGE_BATCH = 100;
const MAX_LEN = 1000;
const PAGE = 20;

/** Average (1 decimal) and count of an agency's visible ratings, written to the agency. */
async function recompute(agencyId) {
  const [row] = await Rating.aggregate([
    { $match: { agency: new mongoose.Types.ObjectId(String(agencyId)), hidden: false } },
    { $group: { _id: null, avg: { $avg: '$stars' }, n: { $sum: 1 } } },
  ]);
  const rating = row ? Math.round(row.avg * 10) / 10 : 0;
  await Agency.updateOne({ _id: agencyId }, { $set: { rating, reviewCount: row?.n || 0 } });
  return { rating, reviewCount: row?.n || 0 };
}

async function rateBooking(user, bookingId, body = {}) {
  if (typeof bookingId !== 'string' || !mongoose.isValidObjectId(bookingId))
    throw new HttpError(404, 'Booking not found');
  const stars = Number(body.stars);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new HttpError(400, 'Pick 1 to 5 stars');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (text.length > MAX_LEN) throw new HttpError(400, `Keep it under ${MAX_LEN} characters`);

  // Only your own booking, and only once the trip is over.
  const booking = await Booking.findOne({ _id: bookingId, user: user._id });
  if (!booking) throw new HttpError(404, 'Booking not found');
  if (!tripFinished(booking)) {
    throw new HttpError(409, 'You can rate this trip once it’s over', 'TRIP_NOT_FINISHED');
  }

  const rating = await Rating.findOneAndUpdate(
    { booking: booking._id },
    {
      $set: { stars, text },
      $setOnInsert: { booking: booking._id, user: user._id, agency: booking.agency, trip: booking.trip },
    },
    { upsert: true, new: true, runValidators: true }
  ).lean();
  const agency = await recompute(booking.agency);
  return { rating, agency };
}

/** { [bookingId]: { stars, text } } for the signed-in traveller (My Trips). */
async function mine(user) {
  const rows = await Rating.find({ user: user._id }).select('booking stars text').lean();
  return Object.fromEntries(rows.map((r) => [String(r.booking), { stars: r.stars, text: r.text }]));
}

/** Finished trips the traveller hasn't rated yet, most recent first. */
async function pending(user) {
  const rated = await Rating.distinct('booking', { user: user._id });
  const done = await Booking.find({
    user: user._id,
    _id: { $nin: rated },
    status: { $ne: 'cancelled' },
    checkOut: { $lte: new Date() },
  })
    .select('trip agency checkOut status')
    .populate('trip', 'name')
    .populate('agency', 'name')
    .sort({ checkOut: -1 })
    .limit(10)
    .lean();
  return done.filter((b) => tripFinished(b));
}

/** Public: summary + newest ratings for an agency page. */
async function forAgency(agencyId, { before, limit = PAGE } = {}) {
  if (typeof agencyId !== 'string' || !mongoose.isValidObjectId(agencyId)) throw new HttpError(400, 'Invalid agency');
  const agency = await Agency.findById(agencyId).select('owner isVerified rating reviewCount').lean();
  if (!agency || !isPublicAgency(agency)) throw new HttpError(404, 'Agency not found');
  const filter = { agency: agency._id, hidden: false };
  const cursor = before ? new Date(before) : null;
  if (cursor && !Number.isNaN(cursor.getTime())) filter.createdAt = { $lt: cursor };
  const size = Math.min(Math.max(parseInt(limit, 10) || PAGE, 1), 50);
  const [rows, breakdown] = await Promise.all([
    Rating.find(filter)
      .select('user trip stars text reply createdAt')
      .sort({ createdAt: -1 })
      .limit(size + 1)
      .populate('user', PUBLIC_USER)
      .populate('trip', 'name')
      .lean(),
    Rating.aggregate([
      { $match: { agency: agency._id, hidden: false } },
      { $group: { _id: '$stars', n: { $sum: 1 } } },
    ]),
  ]);
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  breakdown.forEach((b) => {
    counts[b._id] = b.n;
  });
  // Always from the real ratings, never the stored (possibly seeded) fields.
  const count = breakdown.reduce((sum, b) => sum + b.n, 0);
  const total = breakdown.reduce((sum, b) => sum + b._id * b.n, 0);
  return {
    average: count ? Math.round((total / count) * 10) / 10 : 0,
    count,
    breakdown: counts,
    ratings: rows.slice(0, size),
    hasMore: rows.length > size,
  };
}

/**
 * Startup: every agency's rating / reviewCount = its real, visible traveller
 * ratings (0 when it has none). Wipes any seeded or hand-typed numbers. One
 * aggregate + one bulk write, so it stays cheap with many agencies.
 */
async function syncAllAgencyRatings() {
  const rows = await Rating.aggregate([
    { $match: { hidden: false } },
    { $group: { _id: '$agency', avg: { $avg: '$stars' }, n: { $sum: 1 } } },
  ]);
  const real = new Map(rows.map((r) => [String(r._id), r]));
  const agencies = await Agency.find({}, 'rating reviewCount').lean();
  const ops = [];
  for (const a of agencies) {
    const r = real.get(String(a._id));
    const rating = r ? Math.round(r.avg * 10) / 10 : 0;
    const reviewCount = r ? r.n : 0;
    if (a.rating !== rating || a.reviewCount !== reviewCount) {
      ops.push({ updateOne: { filter: { _id: a._id }, update: { $set: { rating, reviewCount } } } });
    }
  }
  if (ops.length) await Agency.bulkWrite(ops, { ordered: false });
  return ops.length;
}

/** Account deletion: drop the person's ratings and fix the agencies' scores. */
async function removeUserRatings(userId) {
  const agencies = await Rating.distinct('agency', { user: userId });
  await Rating.deleteMany({ user: userId });
  await Promise.all(agencies.map((a) => recompute(a)));
}

/**
 * Once a trip is over, ask the traveller (once) how it was: an Inbox
 * notification + push that opens the rating sheet. Runs from the
 * maintenance job. Each booking is claimed atomically (rateNudgedAt) so two
 * workers can't both send it; already-rated and old trips are skipped.
 */
async function nudgeFinishedTrips(now = new Date()) {
  const candidates = await Booking.find({
    status: 'completed',
    rateNudgedAt: { $exists: false },
    checkOut: { $lte: now, $gte: new Date(now.getTime() - NUDGE_WINDOW_MS) },
  })
    .select('user trip agency')
    .populate('trip', 'name')
    .populate('agency', 'name')
    .limit(NUDGE_BATCH)
    .lean();
  if (!candidates.length) return 0;
  const rated = new Set(
    (await Rating.distinct('booking', { booking: { $in: candidates.map((b) => b._id) } })).map(String)
  );
  let sent = 0;
  for (const b of candidates) {
    const claim = await Booking.updateOne(
      { _id: b._id, rateNudgedAt: { $exists: false } },
      { $set: { rateNudgedAt: now } }
    );
    if (!claim.modifiedCount || rated.has(String(b._id)) || !b.trip || !b.agency) continue;
    const text = `${b.trip.name || 'your trip'} with ${b.agency.name || 'your agency'}`;
    try {
      await notifications.recordNow({ user: b.user, type: 'rate_trip', booking: b._id, text });
      sent += 1;
    } catch {
      // A failed notification is not worth retrying into a second nudge.
    }
  }
  return sent;
}

/**
 * The agency answers a rating on its own page. Empty text removes the
 * reply. Only the agency's owner account can do it; the traveller is told.
 */
async function reply(user, ratingId, body = {}) {
  if (typeof ratingId !== 'string' || !mongoose.isValidObjectId(ratingId)) throw new HttpError(404, 'Review not found');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (text.length > MAX_LEN) throw new HttpError(400, `Keep it under ${MAX_LEN} characters`);
  if (user.role !== 'agency') throw new HttpError(403, 'Only the agency can reply');
  const agency = await Agency.findOne({ owner: user._id }).select('_id').lean();
  const rating = agency && (await Rating.findOne({ _id: ratingId, agency: agency._id, hidden: false }));
  if (!rating) throw new HttpError(404, 'Review not found');
  const first = !rating.reply?.text;
  rating.reply = text ? { text, at: new Date() } : undefined;
  await rating.save();
  if (text && first) {
    notifications.record({ user: rating.user, actor: user._id, type: 'rating_reply', text: text.slice(0, 120) });
  }
  return { reply: rating.reply || null };
}

/**
 * Trips the traveller posted a tape for but hasn't rated: the app asks for
 * these (stars + a comment) before letting them carry on. Newest first.
 */
async function required(user) {
  const Reel = require('../reels/reel.model'); // lazy: reels -> booking -> reviews would cycle
  const tagged = await Reel.distinct('booking', { user: user._id, booking: { $ne: null } });
  if (!tagged.length) return [];
  const rated = await Rating.distinct('booking', { booking: { $in: tagged } });
  const todo = await Booking.find({ _id: { $in: tagged, $nin: rated }, user: user._id, status: { $ne: 'cancelled' } })
    .select('trip agency checkOut status')
    .populate('trip', 'name')
    .populate('agency', 'name')
    .sort({ checkOut: -1 })
    .limit(5)
    .lean();
  return todo
    .filter((b) => tripFinished(b))
    .map((b) => ({ bookingId: b._id, tripName: b.trip?.name || '', agencyName: b.agency?.name || '' }));
}

module.exports = {
  required,
  reply,
  nudgeFinishedTrips,
  rateBooking,
  mine,
  pending,
  forAgency,
  recompute,
  removeUserRatings,
  syncAllAgencyRatings,
};
