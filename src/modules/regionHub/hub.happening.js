/**
 * "Happening now" across every state, for Home and its See-all list. Built on
 * the same HubItem rows as each Region Hub (live news + the seasonal guide),
 * so there is one source of truth.
 *
 * Order: live news (newest first), then dated items (ending soonest), then
 * seasonal ones. Seasonal rows rotate daily (a stable per-day shuffle) so Home
 * isn't the same eight states every day; live regions lead.
 */
const crypto = require('crypto');
const { remember } = require('../../infra/redis');
const { HubItem, Spot } = require('./hub.models');
const { STATE_BY_REGION_KEY, isLive } = require('./states');
const SPOT_PHOTOS = require('./hubContent/spotPhotos');

const TTL = 300; // 5 min, like the hub
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// Calendar day/month in India (the app's audience), not the server's zone.
const inIndia = (d) => new Date(d.getTime() + 330 * 60000);
const dayKey = (d) => inIndia(d).toISOString().slice(0, 10);
const shortDate = (d) => `${MONTHS[inIndia(d).getUTCMonth()]} ${inIndia(d).getUTCDate()}`;

function tagFor(i, now) {
  if (i.source === 'news') return i.reportedAt && dayKey(i.reportedAt) === dayKey(now) ? 'LIVE · TODAY' : 'LIVE';
  if (i.startsAt && i.startsAt > now) return `FROM ${shortDate(i.startsAt)}`;
  if (i.endsAt) return `TILL ${shortDate(i.endsAt)}`;
  return 'THIS SEASON';
}

const shuffleKey = (seed, s) =>
  crypto
    .createHash('md5')
    .update(seed + s)
    .digest('hex');

function rank(rows, now) {
  const seed = dayKey(now);
  const group = (i) => (i.source === 'news' ? 0 : i.endsAt || i.startsAt ? 1 : 2);
  return rows.sort((a, b) => {
    const g = group(a) - group(b);
    if (g) return g;
    if (group(a) === 0) return (b.reportedAt || 0) - (a.reportedAt || 0);
    if (group(a) === 1) return (a.endsAt || a.startsAt) - (b.endsAt || b.startsAt);
    const live = Number(isLive(b.region)) - Number(isLive(a.region));
    if (live) return live;
    return shuffleKey(seed, a.slug) < shuffleKey(seed, b.slug) ? -1 : 1;
  });
}

/** Every happening item live right now, ranked: [{ id, title, place, state, ... }]. */
async function computeAll(now = new Date()) {
  const month = inIndia(now).getUTCMonth() + 1;
  const rows = await HubItem.find({ section: 'happening', active: true })
    .select('slug region kind title meta place source startsAt endsAt months reportedAt priority')
    .lean();
  const showing = rows
    .filter((i) => !i.startsAt || i.startsAt <= now || i.startsAt - now < 14 * 86400000)
    .filter((i) => !i.endsAt || i.endsAt >= now)
    .filter((i) => !i.months?.length || i.months.includes(month));
  // Where a state has live news, its seasonal rows step aside (as in the hub).
  const newsStates = new Set(showing.filter((i) => i.source === 'news').map((i) => i.region));
  const picked = showing.filter((i) => i.source === 'news' || !newsStates.has(i.region));

  const places = [...new Set(picked.map((i) => i.place).filter(Boolean))];
  const spots = places.length ? await Spot.find({ key: { $in: places } }, 'key name').lean() : [];
  const spotName = new Map(spots.map((s) => [s.key, s.name]));

  return rank(picked, now).map((i) => ({
    id: i.slug,
    kind: i.kind,
    title: i.title,
    meta: i.meta || '',
    place: spotName.get(i.place) || '',
    state: STATE_BY_REGION_KEY.get(i.region)?.name || '',
    regionKey: i.region,
    tag: tagFor(i, now),
    coverUrl: SPOT_PHOTOS[i.place]?.[0] || '',
    startsAt: i.startsAt || null,
    endsAt: i.endsAt || null,
  }));
}

const allHappening = () => remember('hub:v1:happening:all', TTL, () => computeAll());

/** Up to `max` items for Home, at most one per state so the strip varies. */
async function happeningForHome(max = 8) {
  const seen = new Set();
  const out = [];
  for (const item of await allHappening()) {
    if (seen.has(item.regionKey)) continue;
    seen.add(item.regionKey);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/** Paginated full list: offset cursor over the cached ranking. */
async function happeningPage({ cursor = 0, limit = 20 } = {}) {
  const all = await allHappening();
  const items = all.slice(cursor, cursor + limit);
  const next = cursor + items.length;
  return { items, nextCursor: next < all.length ? String(next) : null, total: all.length };
}

module.exports = { happeningForHome, happeningPage, computeAll, tagFor };
