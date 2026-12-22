/**
 * One "Happening now" / "Don't miss" item's own page (GET /api/happening/:slug).
 *
 * Only the item: what it is, when, where, the description and how sure we
 * are about the dates. The app adds a "Book a trip to <place>" button that
 * lists that place's trips. Public and the same for everyone, so it's cached
 * like the hub.
 */
const { remember } = require('../../infra/redis');
const { HttpError } = require('../../shared/http');
const { HubItem, Spot } = require('./hub.models');
const { cacheKey, TTL } = require('./hub.service');
const { tagFor, whenLabel, isSeasonal } = require('./hub.when');
const { STATE_BY_REGION_KEY } = require('./states');
const SPOT_PHOTOS = require('./hubContent/spotPhotos');

const SLUG = /^[a-z0-9-]{1,80}$/;
const GONE = 'This item isn’t available anymore';

async function computeItemPage(slug, now = new Date()) {
  const item = await HubItem.findOne({ slug, active: true }).lean();
  if (!item) throw new HttpError(404, GONE);

  // The spot it's about (e.g. Shimla), if any: trips are booked to that place.
  let spot = null;
  if (item.place) spot = await Spot.findOne({ key: item.place, region: item.region }, 'key name').lean();

  const photo = SPOT_PHOTOS[item.place] || [];
  let source = null;
  if (item.sourceUrl) source = { url: item.sourceUrl, name: item.sourceName || '' };

  return {
    item: {
      id: item.slug,
      section: item.section,
      kind: item.kind,
      title: item.title,
      meta: item.meta || '',
      body: item.body || '',
      tag: tagFor(item, now),
      when: whenLabel(item),
      seasonal: isSeasonal(item), // dates vary year to year: the app says so
      coverUrl: photo[0] || '',
      imageCredit: photo[1] || '',
      source,
      reportedAt: item.reportedAt || null,
    },
    region: { key: item.region, name: STATE_BY_REGION_KEY.get(item.region)?.name || '' },
    place: spot ? { key: spot.key, name: spot.name } : null,
  };
}

/** GET /api/happening/:slug (cached). Unknown or malformed slugs are a 404. */
function getItemPage(slug) {
  const key = String(slug || '').toLowerCase();
  if (!SLUG.test(key)) throw new HttpError(404, GONE);
  return remember(cacheKey('item', key), TTL(), () => computeItemPage(key));
}

module.exports = { getItemPage, computeItemPage };
