/**
 * Turns the model's answer into HubItem rows. Everything from the model is
 * untrusted: each field is length-capped and cleaned, kinds and spot keys
 * are whitelisted, dates are checked against today, and an item survives
 * only if its sourceUrl is https and was really returned by the web search.
 */
const DAY = 86400000;
const LIMITS = { happening: 3, dontMiss: 4 };
const MAX_SPOTS = 6;
const KINDS = { happening: new Set(['weather', 'road', 'event']), dontMiss: new Set(['event']) };
const MAX_AGE_DAYS = 14; // older "happening" reports are stale
const AHEAD_DAYS = 60; // "don't miss" horizon (a little past the asked 45)
const HAPPENING_TTL_DAYS = 3; // news drops off even if the job stops running

/** The JSON object in the answer (tolerates stray prose or a code fence). */
function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Plain text only: no control characters, no markup, collapsed whitespace.
const clean = (v, max) =>
  typeof v === 'string'
    ? v
        // eslint-disable-next-line no-control-regex -- stripping them is the point
        .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';

function day(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00+05:30`); // IST midnight
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Same URL ignoring a trailing slash, so "x.com/a/" matches "x.com/a". */
const norm = (u) => u.replace(/\/+$/, '');

function safeUrl(v, searched) {
  if (typeof v !== 'string') return null;
  let url;
  try {
    url = new URL(v.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const ok = [...searched].some((s) => norm(s) === norm(url.href));
  return ok ? url.href : null;
}

function toItem(raw, section, ctx) {
  const { regionKey, spotKeys, searched, now } = ctx;
  if (!raw || typeof raw !== 'object') return null;
  const title = clean(raw.title, 70);
  const sourceUrl = safeUrl(raw.sourceUrl, searched);
  const kind = KINDS[section].has(raw.kind) ? raw.kind : section === 'dontMiss' ? 'event' : null;
  const date = day(raw.date);
  if (!title || !sourceUrl || !kind || !date) return null;

  let startsAt;
  let endsAt;
  if (section === 'happening') {
    if (date < new Date(now - MAX_AGE_DAYS * DAY) || date > new Date(+now + DAY)) return null;
    startsAt = null;
    endsAt = new Date(+now + HAPPENING_TTL_DAYS * DAY);
  } else {
    const end = day(raw.endDate);
    endsAt = new Date(+(end && end >= date ? end : date) + DAY); // through the last day
    if (endsAt < now || date > new Date(+now + AHEAD_DAYS * DAY)) return null;
    startsAt = null; // show it from now until it ends
  }

  const place = typeof raw.place === 'string' && spotKeys.has(raw.place) ? raw.place : '';
  return {
    region: regionKey,
    section,
    kind,
    title,
    meta: clean(raw.meta, 90),
    body: clean(raw.body, 400),
    place,
    startsAt,
    endsAt,
    reportedAt: date,
    sourceUrl,
    sourceName: clean(raw.sourceName, 60) || new URL(sourceUrl).hostname.replace(/^www\./, ''),
    source: 'news',
    active: true,
  };
}

const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);

/** A trending spot for a state without curated ones. Key is prefixed by state ("tn-ooty"). */
function toSpot(raw, n, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clean(raw.name, 40);
  const sourceUrl = safeUrl(raw.sourceUrl, ctx.searched);
  if (!name || !slug(name) || !sourceUrl) return null;
  const aliases = (Array.isArray(raw.places) ? raw.places : [])
    .map((p) => clean(p, 40).toLowerCase())
    .filter(Boolean)
    .slice(0, 5);
  return {
    key: `${ctx.stateCode.toLowerCase()}-${slug(name)}`,
    region: ctx.regionKey,
    name,
    places: [...new Set([name.toLowerCase(), ...aliases])],
    blurb: clean(raw.reason, 90),
    rank: n + 1,
    source: 'news',
    sourceUrl,
  };
}

/** -> { happening, dontMiss, spots } rows (possibly empty), or null if unreadable. */
function parseNews(text, ctx) {
  const data = extractJson(text || '');
  if (!data) return null;
  const out = {};
  for (const section of Object.keys(LIMITS)) {
    const list = Array.isArray(data[section]) ? data[section] : [];
    const seen = new Set();
    out[section] = list
      .map((raw) => toItem(raw, section, ctx))
      .filter((i) => i && !seen.has(i.title.toLowerCase()) && seen.add(i.title.toLowerCase()))
      .slice(0, LIMITS[section])
      .map((i, n) => ({ ...i, priority: LIMITS[section] - n }));
  }
  const keys = new Set();
  out.spots = (Array.isArray(data.spots) ? data.spots : [])
    .map((raw, n) => toSpot(raw, n, ctx))
    .filter((sp) => sp && !keys.has(sp.key) && keys.add(sp.key))
    .slice(0, MAX_SPOTS)
    .map((sp, n) => ({ ...sp, rank: n + 1 }));
  return out;
}

module.exports = { parseNews, extractJson };
