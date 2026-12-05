/**
 * Region Hub: one call returns everything the hub page needs. The payload is
 * public and identical for every viewer (joined state etc. is overlaid by the
 * app from its own endpoints), so it's cached in Redis under the catalogue
 * prefix: catalog.clear() on any trip/agency change invalidates it too.
 */
const { remember } = require('../../infra/redis');
const Reel = require('../reels/reel.model');
const Agency = require('../trips/agency.model');
const { PUBLIC_AGENCY } = require('../trips/trips.service');
const { CommunityPost } = require('../communities/community.models');
const { memberStats } = require('../communities/communities.service');
const { slugsForRegion } = require('../communities/communities.catalog');
const { HubItem, Spot, Season } = require('./hub.models');
const { resolveRegion, slugify } = require('./regionKeys');
const scope = require('./hub.scope');
const { trendingSpots, rankPackages } = require('./hub.trending');
const { isLive } = require('./states');
const hubNews = require('./hubNews/newsTrigger');
const env = require('../../config/env');
const SPOT_PHOTOS = require('./hubContent/spotPhotos');

const DAY = 86400000;
const TTL = () => env.hub.cacheTtlSec;
const cacheKey = (...parts) => `catalog:v1:hub:${parts.join(':')}`;

/** Current month (1-12) in India, where every region lives. */
const monthInIndia = (now = new Date()) =>
  Number(new Intl.DateTimeFormat('en-IN', { month: 'numeric', timeZone: 'Asia/Kolkata' }).format(now));

// An event tied to a spot shows that spot's photo (the app falls back to the state's).
const shapeItem = (i) => ({
  slug: i.slug,
  kind: i.kind,
  title: i.title,
  meta: i.meta,
  body: i.body,
  place: i.place || null,
  imageUrl: SPOT_PHOTOS[i.place]?.[0] || '',
  imageCredit: SPOT_PHOTOS[i.place]?.[1] || '',
  source: i.sourceUrl ? { url: i.sourceUrl, name: i.sourceName } : null,
  reportedAt: i.reportedAt || null,
});

/** Items live now: dated window (if any) contains now, and month matches (if listed). */
async function liveItems(regionKey, section, now = new Date(), extra = {}) {
  const month = monthInIndia(now);
  const rows = await HubItem.find({ region: regionKey, section, active: true, ...extra })
    .sort({ priority: -1 })
    .limit(40)
    .lean();
  const showing = rows
    .filter((i) => (!i.startsAt || i.startsAt <= now) && (!i.endsAt || i.endsAt >= now))
    .filter((i) => !i.months?.length || i.months.includes(month));
  // Live, sourced news wins; the seasonal guide fills in when there is none.
  const news = showing.filter((i) => i.source === 'news');
  return (news.length ? news : showing).map(shapeItem);
}

/** Region, spots and location keys: the shared context every hub call needs. */
async function context(idOrKey) {
  const region = await resolveRegion(idOrKey);
  const spots = await Spot.find({ region: region.key }).sort({ rank: 1 }).lean();
  const keys = await scope.locationKeys(region, spots);
  const placeNames = [...new Set([...spots.flatMap((s) => s.places), ...(region.subLocations || [])])];
  return { region, spots, keys, placeNames };
}

async function communitiesFor(regionKey, now) {
  const slugs = slugsForRegion(regionKey);
  if (!slugs.length) return [];
  const [stats, today] = await Promise.all([
    memberStats(),
    CommunityPost.aggregate([
      { $match: { community: { $in: slugs }, createdAt: { $gte: new Date(now - DAY) } } },
      { $group: { _id: '$community', n: { $sum: 1 } } },
    ]),
  ]);
  const posts = new Map(today.map((r) => [r._id, r.n]));
  return slugs.map((slug) => ({
    slug,
    ...(stats[slug] || { members: 0, online: 0 }),
    postsToday: posts.get(slug) || 0,
  }));
}

async function computeHub(idOrKey, now = new Date()) {
  const { region, spots, keys, placeNames } = await context(idOrKey);
  // Trips and operators only where we operate; elsewhere they launch soon.
  const live = isLive(region.key);
  const agencyFilter = { region: region._id, ...PUBLIC_AGENCY };
  const newsStatus = await hubNews.statusFor(region.key); // also queues a refresh when stale
  const [season, happening, dontMiss, spotsRanked, tapes, tapesThisWeek, trips, communities, agencies, agencyCount] =
    await Promise.all([
      Season.findOne({ region: region.key, months: monthInIndia(now) }).lean(),
      liveItems(region.key, 'happening', now),
      liveItems(region.key, 'dontMiss', now),
      trendingSpots(spots, keys, now),
      keys.length ? scope.tapesQuery(keys).sort({ views: -1, createdAt: -1 }).limit(10).lean() : [],
      keys.length
        ? Reel.countDocuments({
            ...scope.PLAYABLE,
            locationKey: { $in: keys },
            createdAt: { $gte: new Date(now - 7 * DAY) },
          })
        : 0,
      live ? scope.tripsQuery(region, placeNames).limit(60).lean() : [],
      communitiesFor(region.key, now),
      live ? Agency.find(agencyFilter).sort({ isVerified: -1, rating: -1, reviewCount: -1 }).limit(3).lean() : [],
      live ? Agency.countDocuments(agencyFilter) : 0,
    ]);
  const packages = await rankPackages(trips, now);
  return {
    region: {
      _id: region._id,
      key: region.key,
      name: region.name,
      tagline: region.tagline || '',
      description: region.description || '',
      imageUrl: region.imageUrl || '',
      imageType: region.imageType || 'mountain',
      stateCode: region.stateCode,
      live,
    },
    news: { status: newsStatus }, // 'ready' | 'pending' (first fetch running) | 'off'
    season: season ? { icon: season.icon, label: season.label } : null,
    hero: { imageUrl: region.imageUrl || '' }, // the app bundles a photo per hub region
    stats: { spots: spots.length || region.spotCount || 0, tapesThisWeek, communities: communities.length },
    happening: happening.slice(0, 6),
    dontMiss: dontMiss.slice(0, 4),
    dontMissTotal: dontMiss.length,
    trendingSpots: spotsRanked.slice(0, 6),
    tapes: tapes.map(scope.shapeTape),
    packages: packages.slice(0, 5),
    packageCount: packages.length,
    communities,
    agencies,
    agencyCount,
  };
}

/** GET /regions/:id/hub (cached; the raw param is part of the key). */
const getHub = (idOrKey) => remember(cacheKey(slugify(idOrKey) || 'x'), TTL(), () => computeHub(idOrKey));

module.exports = { getHub, computeHub, context, liveItems, monthInIndia, cacheKey, TTL };
