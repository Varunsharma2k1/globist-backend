/**
 * Parses and bounds the planner's query. Everything is normalised (dates to
 * whole days, budget to ₹500 steps, vibes sorted) so equal plans share one
 * cache entry and the key space stays small.
 */
const { HttpError } = require('../../shared/http');

const DAY = 86400000;
const VIBES = {
  trek: { tags: ['Trekking'], difficulty: ['moderate', 'hard'] },
  snow: { tags: ['Snow'], imageTypes: ['snow'] },
  adventure: { tags: ['Paragliding', 'Rafting'] },
  camping: { tags: ['Camping', 'Bonfire'] },
  chill: { tags: ['Hotel stay', 'Meals'], difficulty: ['easy'] },
  sightseeing: { tags: ['Sightseeing'] },
  nature: { imageTypes: ['valley', 'jungle', 'mountain'] },
  beach: { imageTypes: ['beach'] },
};

const day = (v, what) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) throw new HttpError(400, `${what} must be YYYY-MM-DD`);
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, `${what} is not a date`);
  return d;
};
const int = (v, def, min, max, what) => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${what} must be ${min}–${max}`);
  return Math.round(n);
};

function parseMatchQuery(q, now = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const from = q.from ? day(q.from, 'from') : today;
  const to = q.to ? day(q.to, 'to') : new Date(+from + 30 * DAY);
  if (to < from) throw new HttpError(400, 'to must be on or after from');
  if (+to - +from > 120 * DAY) throw new HttpError(400, 'Pick a window of 120 days or less');
  if (+from > +today + 548 * DAY) throw new HttpError(400, 'Dates must be within 18 months');

  const people = int(q.people, 2, 1, 20, 'people');
  const budgetRaw = int(q.budgetMax, 0, 0, 1000000, 'budgetMax');
  const budgetMax = budgetRaw ? Math.max(500, Math.round(budgetRaw / 500) * 500) : 0; // 0 = any
  const days = q.days ? int(q.days, 0, 1, 30, 'days') : 0;

  const vibes = [
    ...new Set(
      String(q.vibes || '')
        .split(',')
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (vibes.length > 6) throw new HttpError(400, 'Pick up to 6 vibes');
  const unknown = vibes.filter((v) => !VIBES[v]);
  if (unknown.length) throw new HttpError(400, `Unknown vibe: ${unknown[0]}`);
  vibes.sort();

  const region = q.region ? String(q.region).trim().slice(0, 80) : '';
  return { region, from: from < today ? today : from, to, people, budgetMax, days, vibes };
}

const cacheKeyFor = (p) =>
  [
    p.region || '-',
    p.from.toISOString().slice(0, 10),
    p.to.toISOString().slice(0, 10),
    p.people,
    p.budgetMax,
    p.days,
    p.vibes.join('+') || '-',
  ].join(':');

module.exports = { parseMatchQuery, cacheKeyFor, VIBES, DAY };
