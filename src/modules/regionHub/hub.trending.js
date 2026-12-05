/**
 * Ranking from real activity, with curated order as the fallback so a new
 * region still looks right on day one:
 *  - spots: tapes posted in the last 14 days (views weigh in), then Spot.rank
 *  - packages: bookings in the last 30 days + seat pressure, then featured
 * Both are aggregate-only (no per-viewer data), so the result is cacheable.
 */
const Reel = require('../reels/reel.model');
const Booking = require('../booking/booking.model');
const { PLAYABLE, headOf, nextDeparture } = require('./hub.scope');

const DAY = 86400000;

/** Spots ordered by recent tape activity: [{ ...spot, tapes, reason }]. */
async function trendingSpots(spots, keys, now = new Date()) {
  if (!spots.length) return [];
  const rows = keys.length
    ? await Reel.aggregate([
        { $match: { ...PLAYABLE, locationKey: { $in: keys }, createdAt: { $gte: new Date(now - 14 * DAY) } } },
        { $group: { _id: '$locationKey', tapes: { $sum: 1 }, views: { $sum: { $ifNull: ['$views', 0] } } } },
      ])
    : [];
  const bySpot = new Map(spots.map((s) => [s.key, { tapes: 0, views: 0 }]));
  for (const r of rows) {
    const head = headOf(r._id);
    const spot = spots.find((s) => s.places.includes(head));
    if (!spot) continue;
    const agg = bySpot.get(spot.key);
    agg.tapes += r.tapes;
    agg.views += r.views;
  }
  const score = (s) => {
    const a = bySpot.get(s.key);
    return a.tapes * 10 + Math.log10(1 + a.views);
  };
  return [...spots]
    .sort((a, b) => score(b) - score(a) || a.rank - b.rank)
    .map((s, i) => {
      const { tapes } = bySpot.get(s.key);
      return {
        key: s.key,
        name: s.name,
        imageUrl: s.imageUrl || '',
        imageCredit: s.imageCredit || '',
        blurb: s.blurb || '',
        rank: i + 1,
        tapes,
        reason: tapes ? `${tapes} new tape${tapes === 1 ? '' : 's'} this fortnight` : s.blurb || '',
      };
    });
}

/** A short demand line for a trip card, or null. Most urgent wins. */
function signalFor(trip, booked30, now = new Date()) {
  const dep = nextDeparture(trip, now);
  if (dep && typeof dep.seatsLeft === 'number' && dep.seatsLeft > 0 && dep.seatsLeft <= 5) {
    return { kind: 'seats', label: `Only ${dep.seatsLeft} seat${dep.seatsLeft === 1 ? '' : 's'} left` };
  }
  if (dep && dep.status === 'filling_fast') return { kind: 'filling', label: 'Filling fast' };
  if (booked30 >= 3) return { kind: 'booked', label: `${booked30} booked this month` };
  return null;
}

/** Trips ranked by demand, each with `signal` and `nextDeparture`. */
async function rankPackages(trips, now = new Date()) {
  if (!trips.length) return [];
  const counts = await Booking.aggregate([
    {
      $match: {
        trip: { $in: trips.map((t) => t._id) },
        status: { $in: ['confirmed', 'completed', 'pending'] },
        createdAt: { $gte: new Date(now - 30 * DAY) },
      },
    },
    { $group: { _id: '$trip', n: { $sum: 1 } } },
  ]);
  const booked = new Map(counts.map((c) => [String(c._id), c.n]));
  return trips
    .map((t) => {
      const n = booked.get(String(t._id)) || 0;
      const dep = nextDeparture(t, now);
      const signal = signalFor(t, n, now);
      const urgency = signal ? { seats: 3, filling: 2, booked: 1 }[signal.kind] : 0;
      return {
        ...t,
        booked30: n,
        signal,
        nextDeparture: dep,
        _score: n * 5 + urgency * 3 + (t.isFeatured ? 2 : 0) + (dep ? 1 : 0),
      };
    })
    .sort((a, b) => b._score - a._score)
    .map(({ _score, ...t }) => t);
}

module.exports = { trendingSpots, rankPackages, signalFor };
