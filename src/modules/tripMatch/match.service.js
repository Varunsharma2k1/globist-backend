/**
 * Plan a trip: "Himachal, 2 people, mid-Jan, ≤ ₹15k, snow + trek" -> ranked
 * trips. Exact matches first; if there are few, the closest near-misses
 * follow, each with what's different. Public data only, so results are
 * cached under the catalogue prefix (cleared on any trip change).
 */
const Trip = require('../trips/trip.model');
const { PUBLIC_TRIP } = require('../trips/trips.service');
const { remember } = require('../../infra/redis');
const { context } = require('../regionHub/hub.service');
const { tripsQuery } = require('../regionHub/hub.scope');
const { scoreTrip } = require('./match.score');
const { cacheKeyFor } = require('./match.validate');

const CANDIDATES = 400; // ample for one region; bounded for "anywhere"
const MAX_RESULTS = 20;
const TTL_SEC = 120;
const AGENCY = 'name location rating reviewCount isVerified categories imageType startingPrice';
const LIGHT = '-itinerary -packingList -inclusions -exclusions -notes -cancellationPolicy';

async function candidates(p) {
  // A generous price ceiling keeps "₹X over budget" near-misses in play.
  const price = p.budgetMax ? { pricePerPerson: { $lte: Math.round(p.budgetMax * 1.25) } } : {};
  if (p.region) {
    const { region, placeNames } = await context(p.region);
    const q = tripsQuery(region, placeNames).where(price).limit(CANDIDATES).lean();
    return { region, trips: await q };
  }
  const trips = await Trip.find({ ...PUBLIC_TRIP, ...price })
    .select(LIGHT)
    .populate('agency', AGENCY)
    .populate('region', 'name key')
    .sort({ isFeatured: -1, activeUsers: -1 })
    .limit(CANDIDATES)
    .lean();
  return { region: null, trips };
}

function noteFor(exactCount, closeCount) {
  if (exactCount >= 3) return null;
  if (exactCount > 0) return 'A few exact matches, plus the closest options.';
  if (closeCount > 0) return 'No fixed departures in your window. These are the closest, some run on request.';
  return 'Nothing matches yet. Try wider dates or a higher budget.';
}

async function computeMatch(p) {
  const { region, trips } = await candidates(p);
  const scored = trips
    .filter((t) => t.agency) // agency deleted -> not bookable
    .map((t) => ({ t, s: scoreTrip(t, p) }))
    .sort((a, b) => b.s.score - a.s.score);

  const shape = ({ t, s }) => ({
    ...t,
    match: { score: s.score, gaps: s.gaps, vibes: s.vibesMatched },
    nextDeparture: s.departure,
  });
  const exact = scored.filter((x) => x.s.exact).slice(0, MAX_RESULTS);
  const closest = scored.filter((x) => !x.s.exact && x.s.close).slice(0, Math.max(0, MAX_RESULTS - exact.length));

  return {
    region: region ? { _id: region._id, key: region.key, name: region.name } : null,
    query: { ...p, from: p.from.toISOString().slice(0, 10), to: p.to.toISOString().slice(0, 10) },
    matches: exact.map(shape),
    closest: closest.map(shape),
    note: noteFor(exact.length, closest.length),
  };
}

/** Cached per normalised plan (see match.validate). */
const matchTrips = (p) => remember(`catalog:v1:match:${cacheKeyFor(p)}`, TTL_SEC, () => computeMatch(p));

module.exports = { matchTrips, computeMatch };
