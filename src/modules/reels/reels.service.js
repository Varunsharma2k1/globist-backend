/**
 * Reels business rules shared by every "create a reel" route.
 *
 * Agency tagging ("affiliate" reels) is earned, never claimed: a reel is
 * linked to an agency ONLY through a booking the poster made on TripTape
 * (a trip, or a hostel/stay), and only once that trip or stay is over.
 * The agency comes from that booking — never from the request — so nobody
 * can tag an agency they didn't travel with by calling the API directly.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Reel = require('./reel.model');
const Booking = require('../booking/booking.model');
const Agency = require('../trips/agency.model');
const { StayBooking } = require('../stays/stay.models');
const { todayIST } = require('../stays/stays.stock');
const { tripFinished } = require('../booking/booking.service');
const { remember, cache } = require('../../infra/redis');
const { READ_REPLICA } = require('../../infra/mongo');

// Never sent to the app: the private upload key, the tagged booking, old likes array.
const PRIVATE_FIELDS = '-rawKey -booking -stayBooking -likedBy';

const validId = (id) => typeof id === 'string' && mongoose.isValidObjectId(id);

/** Tag from a hostel/stay booking: same rules as a trip (own booking, after checkout, not cancelled, once). */
async function stayAffiliation(user, stayBookingId) {
  if (!validId(stayBookingId)) throw new HttpError(400, 'Invalid booking');
  const b = await StayBooking.findOne({ _id: stayBookingId, user: user._id })
    .select('stay agency agencyCode status checkOut tapeUsedAt')
    .lean();
  if (!b) throw new HttpError(403, 'You can only tag a stay you booked');
  if (b.status === 'cancelled' || b.status === 'pending')
    throw new HttpError(409, 'This booking can’t be tagged', 'BOOKING_NOT_TAGGABLE');
  if (b.status !== 'completed' && b.checkOut > todayIST()) {
    throw new HttpError(
      409,
      `You can post a tape for this stay from your checkout day (${b.checkOut}).`,
      'TRIP_NOT_FINISHED'
    );
  }
  if (b.tapeUsedAt || (await Reel.exists({ stayBooking: b._id, user: user._id }))) {
    throw new HttpError(409, 'You already posted a tape for this stay', 'BOOKING_ALREADY_TAGGED');
  }
  return {
    agency: b.agency,
    agencyCode: b.agencyCode || (await Agency.codeFor(b.agency)),
    stay: b.stay,
    stayBooking: b._id,
    isAffiliate: true,
  };
}

/**
 * @param {Object} user  req.user
 * @param {string} [bookingId]      a trip booking
 * @param {string} [stayBookingId]  or a hostel/stay booking (never both)
 * @returns {Promise<{agency?: ObjectId, booking?: ObjectId, stay?: ObjectId, stayBooking?: ObjectId, isAffiliate: boolean}>}
 */
async function resolveAffiliation(user, bookingId, stayBookingId) {
  // Tapes come from travellers who went on the trip; agencies don't post their own.
  if (user.role === 'agency') {
    throw new HttpError(
      403,
      'Agency accounts can’t post tapes. Travellers who go with you post them.',
      'AGENCY_CANT_POST'
    );
  }
  if (bookingId && stayBookingId) throw new HttpError(400, 'Tag one trip or one stay, not both');
  if (stayBookingId) return stayAffiliation(user, stayBookingId);
  if (!bookingId) return { isAffiliate: false }; // plain post: no agency, whatever the client sent
  if (typeof bookingId !== 'string' || !mongoose.isValidObjectId(bookingId)) {
    throw new HttpError(400, 'Invalid booking');
  }
  const booking = await Booking.findOne({ _id: bookingId, user: user._id }).select(
    'agency agencyCode status checkOut tapeUsedAt'
  );
  if (!booking) throw new HttpError(403, 'You can only tag a trip you booked');
  // Only after the trip is over (and so can no longer be cancelled): a tape
  // and its reward can't be earned on a booking that later gets cancelled.
  if (!tripFinished(booking)) {
    if (booking.status === 'cancelled' || booking.status === 'pending') {
      throw new HttpError(409, 'This booking can’t be tagged', 'BOOKING_NOT_TAGGABLE');
    }
    const back = booking.checkOut ? new Date(booking.checkOut).toDateString() : 'your return date';
    throw new HttpError(409, `You can post a tape for this trip after it ends (${back}).`, 'TRIP_NOT_FINISHED');
  }
  if (booking.tapeUsedAt || (await Reel.exists({ booking: booking._id, user: user._id }))) {
    throw new HttpError(409, 'You already posted a tape for this trip', 'BOOKING_ALREADY_TAGGED');
  }
  return {
    agency: booking.agency,
    agencyCode: booking.agencyCode || (await Agency.codeFor(booking.agency)),
    booking: booking._id,
    isAffiliate: true,
  };
}

/**
 * Public, finished reels linked to an agency (its profile). Since the agency
 * is only ever set from a verified booking (or by our own seed data), every
 * reel here is genuine.
 */
function agencyReels(agencyId, { limit = 30 } = {}) {
  return Reel.find({
    agency: agencyId,
    postedByAgency: { $ne: true }, // traveller tapes only — the agency's own promos are separate
    status: { $in: ['ready', null] },
    mediaUrl: { $nin: [null, ''] },
  })
    .select(PRIVATE_FIELDS)
    .populate('user', 'name explorerTier avatar')
    .sort({ createdAt: -1 })
    .limit(limit)
    .read(READ_REPLICA)
    .lean();
}

// A tape "counts" once it's playable: finished processing and has a video.
const PLAYABLE = { status: { $in: ['ready', null] }, mediaUrl: { $nin: [null, ''] } };

/** Guest tapes of one hostel/stay (its page), newest first. Only ever set from a verified stay booking. */
function stayReels(stayId, { limit = 20 } = {}) {
  return Reel.find({ stay: stayId, ...PLAYABLE })
    .select(PRIVATE_FIELDS)
    .populate('user', 'name explorerTier avatar')
    .sort({ createdAt: -1 })
    .limit(limit)
    .read(READ_REPLICA)
    .lean();
}

/**
 * Live map numbers from the tapes themselves (no extra data stored):
 *   tapes = playable tapes
 *   spots = distinct tagged locations among them ("Manali" ×10 = 1 spot),
 *           compared case/space-insensitively.
 *
 * Counting them reads every tape, which gets slow as the app grows, so no
 * request ever waits for it: the worker recounts every 5 minutes
 * (refreshTapeStats) and requests read the saved numbers. A request only
 * counts by itself if nothing is saved yet (first start, Redis emptied).
 */
const STATS_KEY = 'reels:stats:v1';
const STATS_TTL_SEC = 900; // a safety net: the worker replaces it every 5 minutes
const STATS_REFRESH_SEC = 300;

async function countTapeStats() {
  const [tapes, spotsAgg] = await Promise.all([
    Reel.countDocuments(PLAYABLE).read(READ_REPLICA),
    Reel.aggregate([
      { $match: { ...PLAYABLE, location: { $nin: [null, ''] } } },
      { $group: { _id: { $toLower: { $trim: { input: '$location' } } } } },
      { $count: 'spots' },
    ]).read(READ_REPLICA),
  ]);
  return { tapes, spots: spotsAgg[0]?.spots || 0 };
}

function tapeStats() {
  return remember(STATS_KEY, STATS_TTL_SEC, countTapeStats);
}

/** Worker (each minute): recount at most every 5 minutes, on one worker only. */
async function refreshTapeStats() {
  if (!(await cache.setNx(`${STATS_KEY}:refreshing`, 1, STATS_REFRESH_SEC))) return false;
  await cache.set(STATS_KEY, await countTapeStats(), STATS_TTL_SEC);
  return true;
}

/**
 * Top 6 tapes by likes. Every visitor sees the same list, so it's cached for
 * 5 minutes instead of sorting the collection on every request.
 */
function trendingReels() {
  return remember('reels:trending:v1', 300, () =>
    Reel.find(PLAYABLE)
      .select(PRIVATE_FIELDS)
      .populate('user', 'name explorerTier avatar')
      .populate('agency', 'name location startingPrice rating imageType')
      .sort({ likes: -1 })
      .limit(6)
      .read(READ_REPLICA)
      .lean()
  );
}

/** Playable tapes per tagged location: [{ key, name, count }] (key = lower/trimmed). */
async function countByLocation() {
  const rows = await Reel.aggregate([
    { $match: { ...PLAYABLE, location: { $nin: [null, ''] } } },
    {
      $group: {
        _id: { $toLower: { $trim: { input: '$location' } } },
        name: { $first: '$location' },
        count: { $sum: 1 },
      },
    },
  ]).read(READ_REPLICA);
  return rows.map((r) => ({ key: r._id, name: r.name, count: r.count }));
}

/** A user's playable tapes for their public profile, without private fields. */
function userReels(userId, { limit = 60 } = {}) {
  return Reel.find({ user: userId, ...PLAYABLE })
    .select(PRIVATE_FIELDS)
    .populate('user', 'name explorerTier avatar')
    .populate('agency', 'name location isVerified')
    .sort({ createdAt: -1 })
    .limit(limit)
    .read(READ_REPLICA)
    .lean();
}

module.exports = {
  PLAYABLE,
  PRIVATE_FIELDS,
  trendingReels,
  userReels,
  resolveAffiliation,
  agencyReels,
  stayReels,
  tapeStats,
  refreshTapeStats,
  countByLocation,
};
