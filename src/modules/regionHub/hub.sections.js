/**
 * "See all" lists and the Spot page. Tapes page by a createdAt cursor (stable
 * as new tapes arrive); the other lists are small and bounded, so they page
 * by offset with a hard cap. Spot pages are cached like the hub.
 */
const mongoose = require('mongoose');
const { remember } = require('../../infra/redis');
const Agency = require('../trips/agency.model');
const { PUBLIC_AGENCY } = require('../trips/trips.service');
const { HttpError } = require('../../shared/http');
const { Spot } = require('./hub.models');
const scope = require('./hub.scope');
const { trendingSpots, rankPackages } = require('./hub.trending');
const { context, liveItems, cacheKey, TTL } = require('./hub.service');
const { isLive } = require('./states');

const SECTIONS = new Set(['tapes', 'packages', 'spots', 'agencies', 'happening', 'dontMiss']);
const MAX_OFFSET = 200;

/** Parse ?limit/?offset/?before safely. */
function paging(q) {
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 30);
  const offset = Math.min(Math.max(parseInt(q.offset, 10) || 0, 0), MAX_OFFSET);
  let before = null;
  if (q.before) {
    // Cursor "<ISO date>_<tape id>" (from nextCursor).
    const [iso, id] = String(q.before).split('_');
    const at = new Date(iso);
    if (Number.isNaN(at.getTime()) || !mongoose.isValidObjectId(id)) throw new HttpError(400, 'Invalid cursor');
    before = { at, id: new mongoose.Types.ObjectId(id) };
  }
  return { limit, offset, before };
}

const page = (all, { offset, limit }) => {
  const items = all.slice(offset, offset + limit);
  const next = offset + limit;
  return { items, nextOffset: next < all.length && next <= MAX_OFFSET ? next : null, total: all.length };
};

async function computeSection(idOrKey, section, p, now = new Date()) {
  const { region, spots, keys, placeNames } = await context(idOrKey);
  switch (section) {
    case 'tapes': {
      if (!keys.length) return { items: [], nextCursor: null };
      const rows = await scope
        .tapesQuery(keys, { before: p.before })
        .sort({ createdAt: -1, _id: -1 })
        .limit(p.limit + 1)
        .lean();
      const more = rows.length > p.limit;
      const items = rows.slice(0, p.limit).map(scope.shapeTape);
      const last = items[items.length - 1];
      return { items, nextCursor: more ? `${new Date(last.createdAt).toISOString()}_${last._id}` : null };
    }
    case 'packages':
      if (!isLive(region.key)) return page([], p);
      return page(
        await rankPackages(
          await scope
            .tripsQuery(region, placeNames)
            .limit(MAX_OFFSET + 30)
            .lean(),
          now
        ),
        p
      );
    case 'spots':
      return page(await trendingSpots(spots, keys, now), p);
    case 'agencies': {
      if (!isLive(region.key)) return { items: [], total: 0, nextOffset: null };
      const filter = { region: region._id, ...PUBLIC_AGENCY };
      const [items, total] = await Promise.all([
        Agency.find(filter).sort({ isVerified: -1, rating: -1, reviewCount: -1 }).skip(p.offset).limit(p.limit).lean(),
        Agency.countDocuments(filter),
      ]);
      const next = p.offset + p.limit;
      return { items, total, nextOffset: next < total && next <= MAX_OFFSET ? next : null };
    }
    default:
      return page(await liveItems(region.key, section, now), p);
  }
}

/** GET /regions/:id/sections/:section */
function getSection(idOrKey, section, query) {
  if (!SECTIONS.has(section)) throw new HttpError(404, 'Unknown section');
  const p = paging(query);
  // Cursor pages aren't cached: every cursor is unique, so caching them would
  // only grow Redis. First pages (the common case) are.
  if (p.before) return computeSection(idOrKey, section, p);
  const key = cacheKey('sec', String(idOrKey).toLowerCase().slice(0, 80), section, p.limit, p.offset);
  return remember(key, TTL(), () => computeSection(idOrKey, section, p));
}

async function computeSpot(idOrKey, spotKey, now = new Date()) {
  const { region, keys } = await context(idOrKey);
  const spot = await Spot.findOne({ key: spotKey, region: region.key }).lean();
  if (!spot) throw new HttpError(404, 'Spot not found');
  const spotKeys = scope.keysForSpot(keys, spot);
  const [tapes, trips, happening, dontMiss] = await Promise.all([
    spotKeys.length ? scope.tapesQuery(spotKeys).sort({ views: -1, createdAt: -1 }).limit(12).lean() : [],
    isLive(region.key) ? scope.tripsQuery(null, spot.places).limit(40).lean() : [],
    liveItems(region.key, 'happening', now, { place: spot.key }),
    liveItems(region.key, 'dontMiss', now, { place: spot.key }),
  ]);
  return {
    region: { _id: region._id, key: region.key, name: region.name },
    spot: {
      key: spot.key,
      name: spot.name,
      blurb: spot.blurb,
      imageUrl: spot.imageUrl,
      imageCredit: spot.imageCredit || '',
      places: spot.places,
      highlights: (spot.highlights || []).map(({ name, note }) => ({ name, note })),
    },
    happening,
    dontMiss,
    tapes: tapes.map(scope.shapeTape),
    packages: (await rankPackages(trips, now)).slice(0, 10),
  };
}

/** GET /regions/:id/spots/:spotKey */
function getSpot(idOrKey, spotKey) {
  const k = String(spotKey || '').toLowerCase();
  if (!/^[a-z0-9-]{1,60}$/.test(k)) throw new HttpError(404, 'Spot not found');
  return remember(cacheKey('spot', String(idOrKey).toLowerCase().slice(0, 80), k), TTL(), () =>
    computeSpot(idOrKey, k)
  );
}

module.exports = { getSection, getSpot, paging };
