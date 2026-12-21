/**
 * Trust signals: who has really been to a community's region.
 *
 *   "Been there" badge : a COMPLETED booking (as the booker or a listed
 *                        companion) on a trip in one of the community's
 *                        regions. Bookings can't be faked, so the badge
 *                        means something.
 *   "Operator" badge   : an agency account (role 'agency').
 *   Trip report proof  : a completed booking from the region, OR one of your
 *                        own tapes whose place is in the region. (A tape's
 *                        place is typed by its poster, so it is weaker proof;
 *                        but the report links to it, and readers can watch it.)
 *
 * Communities that cover no particular region (e.g. solo-trippies): no
 * "Been there" badge, and any completed booking or any tape is proof.
 *
 * A community's regions come from communities.catalog.js (region keys).
 */
const Booking = require('../booking/booking.model');
const Trip = require('../trips/trip.model');
const Region = require('../trips/region.model');
const Reel = require('../reels/reel.model');
const { matchRegion } = require('../agencyPortal/regionFromLocation');
const { CATALOG } = require('./communities.catalog');

const BADGES = { beenThere: 'been-there', operator: 'operator' };

/** The community's regions as Region docs ([] = not tied to a region). */
async function regionsOf(slug) {
  const keys = CATALOG[slug]?.regions || [];
  if (!keys.length) return [];
  return Region.find({ key: { $in: keys } }, '_id name key subLocations').lean();
}

/** Completed bookings where any of `userIds` travelled (booker or companion). */
function completedBookingsQuery(userIds, regionTripIds) {
  return {
    status: 'completed',
    $or: [{ user: { $in: userIds } }, { 'companions.user': { $in: userIds } }],
    ...(regionTripIds ? { trip: { $in: regionTripIds } } : {}),
  };
}

/** Ids of trips in these regions. */
const tripIdsIn = (regions) => Trip.distinct('_id', { region: { $in: regions.map((r) => r._id) } });

/**
 * The badges for each author on a page, in a few queries for the whole page
 * (never one per post).
 *
 * @param slug     the community
 * @param authors  populated users ({ _id, role })
 * @returns Map<userId string, string[]>   e.g. "64ab…" → ['been-there']
 */
async function badgesFor(slug, authors) {
  const out = new Map();
  const add = (id, badge) => out.set(String(id), [...(out.get(String(id)) || []), badge]);

  const unique = [...new Map(authors.filter(Boolean).map((u) => [String(u._id), u])).values()];
  for (const u of unique) if (u.role === 'agency') add(u._id, BADGES.operator);

  const regions = await regionsOf(slug);
  if (!regions.length || !unique.length) return out; // no region: no "Been there"

  const ids = unique.map((u) => u._id);
  const trips = await tripIdsIn(regions);
  const rows = await Booking.find(completedBookingsQuery(ids, trips), 'user companions.user').lean();
  const wanted = new Set(ids.map(String));
  const travelled = new Set();
  for (const b of rows) {
    for (const id of [b.user, ...(b.companions || []).map((c) => c.user)]) {
      if (id && wanted.has(String(id))) travelled.add(String(id));
    }
  }
  for (const id of travelled) add(id, BADGES.beenThere);
  return out;
}

/**
 * What a user can attach as proof to a trip report in this community, the
 * latest first, each trip only once:
 *   { bookings: [{ _id, title, place, checkIn, checkOut }],
 *     tapes:    [{ _id, location, thumbnailUrl, postedAt }],
 *     hasMore:  true when `limit` left some out }
 *
 * `limit` (optional): at most this many in all, bookings first. The app asks
 * for the latest few, then for all of them on "View all". The lists are
 * bounded either way (20 bookings, 50 tapes), so this stays cheap.
 */
async function reportProofsFor(userId, slug, { limit } = {}) {
  const regions = await regionsOf(slug);
  const anywhere = !regions.length;

  const trips = anywhere ? null : await tripIdsIn(regions);
  const bookings = await Booking.find(completedBookingsQuery([userId], trips), 'trip checkIn checkOut')
    .sort({ checkIn: -1 })
    .limit(20)
    .populate({
      path: 'trip',
      select: 'name title places region',
      populate: { path: 'region', select: 'name' },
    })
    .lean();

  const reels = await Reel.find(
    { user: userId, status: 'ready', location: { $ne: '' } },
    'location thumbnailUrl createdAt'
  )
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();
  const regionIds = new Set(regions.map((r) => String(r._id)));
  // A tape counts if its place matches one of the community's regions.
  const inRegion = (reel) => anywhere || regionIds.has(String(matchRegion(reel.location, regions)));

  // The same trip on the same dates (e.g. booked twice) is shown once; so is
  // the same place among the tapes (the newest tape from it).
  const seen = new Set();
  const once = (key) => !seen.has(key) && seen.add(key);

  const all = {
    bookings: bookings
      .filter((b) => once(`b:${b.trip?._id}:${+b.checkIn}:${+b.checkOut}`))
      .map((b) => ({
        _id: String(b._id),
        // Trips are named in `name`; very old ones in `title`.
        title: b.trip?.name || b.trip?.title || 'Trip',
        place: (b.trip?.places || []).slice(0, 2).join(', ') || b.trip?.region?.name || '',
        checkIn: b.checkIn,
        checkOut: b.checkOut,
      })),
    tapes: reels
      .filter(inRegion)
      .filter((r) => once(`t:${r.location.trim().toLowerCase()}`))
      .map((r) => ({
        _id: String(r._id),
        location: r.location,
        thumbnailUrl: r.thumbnailUrl || '',
        postedAt: r.createdAt,
      })),
  };
  if (!limit) return { ...all, hasMore: false };

  const shown = all.bookings.slice(0, limit);
  const tapes = all.tapes.slice(0, limit - shown.length);
  const hasMore = all.bookings.length + all.tapes.length > shown.length + tapes.length;
  return { bookings: shown, tapes, hasMore };
}

/**
 * Checks the proof sent with a new trip report: { booking } or { reel }.
 * Returns what to save on the post, or null if it isn't valid proof.
 *   → { kind: 'booking', booking, label: <trip title> }
 *   → { kind: 'tape', reel, label: <tape place> }
 */
async function checkReportProof(userId, slug, proof = {}) {
  const { bookings, tapes } = await reportProofsFor(userId, slug);
  const booking = bookings.find((b) => b._id === String(proof.booking));
  if (booking) return { kind: 'booking', booking: booking._id, label: booking.title };
  const tape = tapes.find((t) => t._id === String(proof.reel));
  if (tape) return { kind: 'tape', reel: tape._id, label: tape.location };
  return null;
}

module.exports = { BADGES, badgesFor, reportProofsFor, checkReportProof };
