/**
 * "Did you know?" facts.
 *
 * What a day shows, in order of preference:
 *   1. rows written for that day (the 6 AM AI job, or pinned by an admin)
 *   2. otherwise the evergreen rows (no `day`), rotating by date
 * so the app always has something, even if the AI job is off or failed.
 */
const { Fact } = require('./daily.models');
const { contentDay, dayNumber } = require('./day');

const FACTS_PER_DAY = 5;

// ── Facts ──────────────────────────────────────────────────────

const factOut = (f) => ({
  id: f.key,
  category: f.category,
  hook: f.hook,
  title: f.title,
  place: f.place,
  where: f.where,
  regionKey: f.regionKey,
  imageUrl: f.imageUrl || null,
  imageKey: f.imageKey || null,
  story: f.story || [],
  quick: (f.quick || []).map(({ label, value }) => ({ label, value })),
  sourceUrl: f.sourceUrl || null,
});

/** Five evergreen facts for `day`, a different window each day. */
async function rotationFacts(day, count, excludeKeys = []) {
  const pool = await Fact.find({ active: true, day: null, key: { $nin: excludeKeys } })
    .sort({ order: 1, createdAt: 1 })
    .lean();
  if (!pool.length) return [];
  const start = (dayNumber(day) * FACTS_PER_DAY) % pool.length;
  return Array.from({ length: Math.min(count, pool.length) }, (_, i) => pool[(start + i) % pool.length]);
}

async function todaysFacts(day = contentDay()) {
  const own = await Fact.find({ active: true, day }).sort({ order: 1, createdAt: 1 }).limit(FACTS_PER_DAY).lean();
  const fill =
    own.length < FACTS_PER_DAY
      ? await rotationFacts(
          day,
          FACTS_PER_DAY - own.length,
          own.map((f) => f.key)
        )
      : [];
  return { day, facts: [...own, ...fill].map(factOut) };
}

/** One live fact by its key (for shared links), or null. */
async function factByKey(key) {
  const f = await Fact.findOne({ key: String(key), active: true }).lean();
  return f ? factOut(f) : null;
}

module.exports = {
  factByKey,
  FACTS_PER_DAY,
  todaysFacts,
  factOut,
};
