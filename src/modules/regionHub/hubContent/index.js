/**
 * Upserts the curated hub content at startup (all environments: this is
 * editorial content like the gazetteer, not demo data). Idempotent: keyed by
 * slug/key, so redeploys update text without duplicating rows.
 * Also backfills the Region key/state code and the reels' locationKey.
 */
const { HubItem, Spot, Season } = require('../hub.models');
const Region = require('../../trips/region.model');
const Reel = require('../../reels/reel.model');
const { slugify, STATE_BY_KEY } = require('../regionKeys');
const logger = require('../../../infra/logger');
const PHOTOS = require('./spotPhotos');
const HIGHLIGHTS = require('./highlights');

const SOURCES = [
  require('./himachal'),
  require('./uttarakhand'),
  require('./india/north'),
  require('./india/west'),
  require('./india/south'),
  require('./india/east'),
  require('./india/northeast'),
];

const upsertAll = (Model, rows, idField) =>
  rows.length
    ? Model.bulkWrite(
        rows.map((row) => ({
          updateOne: { filter: { [idField]: row[idField] }, update: { $set: row }, upsert: true },
        })),
        { ordered: false }
      )
    : null;

async function backfillRegions() {
  const regions = await Region.find({ $or: [{ key: null }, { stateCode: null }] }, 'name key stateCode').lean();
  for (const r of regions) {
    const key = r.key || slugify(r.name);
    await Region.updateOne(
      { _id: r._id },
      { $set: { key, ...(STATE_BY_KEY[key] && !r.stateCode ? { stateCode: STATE_BY_KEY[key] } : {}) } }
    ).catch(() => {}); // a duplicate key name: leave that row for a human
  }
}

// Reels saved before locationKey existed (or bulk-inserted by the seed).
const backfillReels = () =>
  Reel.updateMany(
    // insertMany fills the schema default ('') without running the save hook.
    { locationKey: { $in: [null, ''] }, location: { $nin: [null, ''] } },
    [{ $set: { locationKey: { $toLower: { $trim: { input: { $ifNull: ['$location', ''] } } } } } }],
    { updatePipeline: true } // Mongoose 9: a list of stages must be allowed explicitly
  );

async function ensureHubContent() {
  try {
    const seasons = SOURCES.flatMap((s) => s.seasons);
    const spots = SOURCES.flatMap((s) => s.spots).map((s) => {
      const [imageUrl = '', imageCredit = ''] = PHOTOS[s.key] || [];
      return { ...s, source: 'curated', imageUrl, imageCredit, highlights: HIGHLIGHTS[s.key] || [] };
    });
    // Seasonal guide rows: shown when a section has no live news (hub.service).
    const items = SOURCES.flatMap((s) => s.items).map((i) => ({ ...i, source: 'curated', active: true }));
    const slugs = items.map((i) => i.slug);
    await Promise.all([
      upsertAll(Season, seasons, 'slug'),
      upsertAll(Spot, spots, 'key'),
      upsertAll(HubItem, items, 'slug'),
      // Curated rows dropped from the sources stop showing.
      HubItem.updateMany({ source: { $ne: 'news' }, slug: { $nin: slugs } }, { $set: { active: false } }),
      backfillRegions(),
      backfillReels(),
    ]);
  } catch (err) {
    logger.warn('[regionHub] content sync failed', { err: err.message }); // never block startup
  }
}

module.exports = { ensureHubContent };
