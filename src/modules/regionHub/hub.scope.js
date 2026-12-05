/**
 * What belongs to a region: its tagged places, tapes and trips. Every query
 * here is index-backed (Place.state, Reel.locationKey, Trip.region) so it
 * stays cheap as data grows; results are cached one level up (hub.service).
 */
const Place = require('../places/place.model');
const Reel = require('../reels/reel.model');
const Trip = require('../trips/trip.model');
const { PUBLIC_TRIP } = require('../trips/trips.service');

// A tape counts once it's playable (same rule as reels.service).
const PLAYABLE = { status: { $in: ['ready', null] }, mediaUrl: { $nin: [null, ''] } };
const TAPE_FIELDS =
  'caption location locationKey mediaUrl hlsUrl thumbnailUrl imageType views likes user creatorHandle createdAt';
const TRIP_AGENCY = 'name location rating reviewCount isVerified categories imageType startingPrice';

const lower = (s) =>
  String(s || '')
    .trim()
    .toLowerCase();
/** "manali, himachal pradesh" -> "manali" (what spots match on). */
const headOf = (key) => lower(String(key).split(',')[0]);

/**
 * Location keys that belong to the region: places geocoded to its state,
 * plus its sub-locations and every curated spot's place names (so a tape
 * tagged "Kaza" counts before the geocoder has seen it).
 */
async function locationKeys(region, spots) {
  const keys = new Set();
  if (region.stateCode) {
    const places = await Place.find({ state: region.stateCode, status: 'ok' }, 'key').lean();
    places.forEach((p) => keys.add(p.key));
  }
  (region.subLocations || []).forEach((s) => keys.add(lower(s)));
  spots.forEach((s) => (s.places || []).forEach((p) => keys.add(lower(p))));
  return [...keys].filter(Boolean);
}

/**
 * Playable tapes for these location keys. `before` = { at, id } cursor
 * (createdAt + _id, so tapes posted in the same millisecond never get skipped).
 */
function tapesQuery(keys, { before } = {}) {
  const filter = { ...PLAYABLE, locationKey: { $in: keys } };
  if (before) filter.$or = [{ createdAt: { $lt: before.at } }, { createdAt: before.at, _id: { $lt: before.id } }];
  return Reel.find(filter).select(TAPE_FIELDS).populate('user', 'name avatar');
}

/** Keys from `keys` whose head is one of a spot's places. */
const keysForSpot = (keys, spot) => keys.filter((k) => spot.places.includes(headOf(k)));

// Trip.places is free text ("Kaza", "kaza"). Matching a few case variants
// keeps the query on the plain { places: 1 } index (a collation would not).
const title = (p) => p.replace(/\b\w/g, (c) => c.toUpperCase());
const caseVariants = (names) => [...new Set(names.flatMap((n) => [lower(n), title(lower(n)), String(n).trim()]))];

/** Public trips in the region: linked by `region`, or listing one of its places. */
function tripsQuery(region, placeNames = []) {
  const or = region?._id ? [{ region: region._id }] : []; // null region: places only
  if (placeNames.length) or.push({ places: { $in: caseVariants(placeNames) } });
  if (!or.length) or.push({ _id: null }); // nothing to match ($or can't be empty)
  return Trip.find({ ...PUBLIC_TRIP, $or: or })
    .select('-itinerary -packingList -inclusions -exclusions')
    .populate('agency', TRIP_AGENCY)
    .populate('region', 'name key');
}

/** Earliest open departure from now (or the legacy `nextSlot`). */
function nextDeparture(trip, now = new Date()) {
  const open = (trip.departures || [])
    .filter((d) => d.status !== 'sold_out' && new Date(d.start) >= now)
    .sort((a, b) => new Date(a.start) - new Date(b.start));
  if (open.length) return open[0];
  return trip.nextSlot && new Date(trip.nextSlot) >= now ? { start: trip.nextSlot } : null;
}

/** Shape a tape for the app (public fields only). */
function shapeTape(t) {
  return {
    _id: t._id,
    caption: t.caption,
    location: t.location,
    mediaUrl: t.mediaUrl,
    hlsUrl: t.hlsUrl,
    thumbnailUrl: t.thumbnailUrl,
    imageType: t.imageType,
    views: t.views || 0,
    likes: t.likes || 0,
    creatorHandle: t.creatorHandle,
    user: t.user ? { _id: t.user._id, name: t.user.name, avatar: t.user.avatar } : null,
    createdAt: t.createdAt,
  };
}

module.exports = {
  PLAYABLE,
  locationKeys,
  tapesQuery,
  keysForSpot,
  tripsQuery,
  nextDeparture,
  shapeTape,
  headOf,
  lower,
};
