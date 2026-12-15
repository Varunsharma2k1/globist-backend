/**
 * Turns the model's answer into Fact and Question rows. Everything from the
 * model is untrusted: text is cleaned and length-capped, categories, regions
 * and photos are whitelisted, and a fact survives only if its sourceUrl is
 * https and was really returned by the web search.
 */
const IMAGES = require('../content/images');
const { CATEGORIES } = require('./dailyPrompt');

const FACTS_WANTED = 5;
const MIN_FACTS = 3; // fewer valid facts than this and the day keeps the rotation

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

const clean = (v, max) =>
  typeof v === 'string'
    ? v
        // eslint-disable-next-line no-control-regex -- stripping them is the point
        .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    : '';

const slug = (v) =>
  String(v)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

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
  if (!searched) return url.href; // published by a trusted caller: https is enough
  return [...searched].some((s) => norm(s) === norm(url.href)) ? url.href : null;
}

// A photo from the same region when the model's pick isn't one we ship.
const FALLBACK_IMAGE = { 'himachal-pradesh': 'manali', uttarakhand: 'uttarakhand-ridges' };
const imageFor = (v, regionKey) =>
  typeof v === 'string' && IMAGES[v] ? v : FALLBACK_IMAGE[regionKey] || 'uttarakhand-ridges';

const seen = (text) => clean(text, 200).toLowerCase();

function toFact(raw, ctx, n) {
  if (!raw || typeof raw !== 'object') return null;
  const region = ctx.regions.find((r) => r.key === raw.regionKey);
  const category = CATEGORIES.find((c) => c.toLowerCase() === String(raw.category || '').toLowerCase());
  const hook = clean(raw.hook, 70);
  const title = clean(raw.title, 90);
  const place = clean(raw.place, 40);
  const story = (Array.isArray(raw.story) ? raw.story : [])
    .map((p) => clean(p, 400))
    .filter(Boolean)
    .slice(0, 4);
  const quick = (Array.isArray(raw.quick) ? raw.quick : [])
    .map((q) => ({ label: clean(q?.label, 14), value: clean(q?.value, 16) }))
    .filter((q) => q.label && q.value)
    .slice(0, 3);
  const sourceUrl = safeUrl(raw.sourceUrl, ctx.searched);
  if (!region || !category || !hook || !title || !place || story.length < 2 || !sourceUrl) return null;
  if (ctx.avoid.has(seen(title)) || ctx.avoid.has(seen(hook))) return null;
  return {
    key: `ai-${ctx.day}-${n}-${slug(place)}`,
    category,
    hook,
    title,
    place,
    where: region.name,
    regionKey: region.key,
    imageKey: imageFor(raw.imageKey, region.key),
    story,
    quick,
    sourceUrl,
    day: ctx.day,
    order: n,
    active: true,
    source: 'ai',
  };
}

function toQuestion(raw, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  let text = clean(raw.question, 80);
  if (!text) return null;
  if (!text.endsWith('?')) text += '?';
  if (ctx.avoid.has(seen(text))) return null;
  const ids = new Set();
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .map((o) => {
      const region = ctx.regions.find((r) => r.key === o?.regionKey);
      const name = clean(o?.name, 30);
      const id = slug(name);
      if (!region || !name || !id || ids.has(id)) return null;
      ids.add(id);
      return {
        id,
        name,
        where: clean(o.where, 30) || region.name,
        regionKey: region.key,
        imageKey: imageFor(o.imageKey, region.key),
      };
    })
    .filter(Boolean)
    .slice(0, 4);
  if (options.length < 4) return null;
  return { key: `ai-${ctx.day}`, question: text, options, day: ctx.day, order: 0, active: true, source: 'ai' };
}

/**
 * ctx: { day, regions: [{key, name}], searched: Set<url> | null, avoid: Set<lowercased title/question> }
 * (searched null = any https sourceUrl is accepted)
 * Returns { facts, question } (facts empty if fewer than MIN_FACTS survive; question may be null).
 */
function parseDaily(text, ctx) {
  return parseDailyObject(extractJson(text || ''), ctx);
}

/** Same checks on an already-parsed object (the admin publish route). */
function parseDailyObject(json, ctx) {
  if (!json || typeof json !== 'object') return { facts: [], question: null };
  const facts = [];
  const places = new Set();
  for (const raw of Array.isArray(json.facts) ? json.facts : []) {
    const f = toFact(raw, ctx, facts.length);
    if (!f || places.has(f.place.toLowerCase())) continue;
    places.add(f.place.toLowerCase());
    facts.push(f);
    if (facts.length === FACTS_WANTED) break;
  }
  return { facts: facts.length >= MIN_FACTS ? facts : [], question: toQuestion(json.question, ctx) };
}

module.exports = { parseDaily, parseDailyObject, extractJson, slug };
