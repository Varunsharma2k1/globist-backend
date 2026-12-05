/**
 * Turns the compact per-state guide format (india/*.js) into hub rows.
 * Content is seasonal editorial (festivals, road and weather seasons, spots),
 * worded as patterns ("Usually Nov–Feb"); `months` decides when it shows
 * ([] = all year). Live news from the hub news job replaces it when present.
 *
 *   seasons:   [months, icon, label]
 *   spots:     [key, name, placesTheyTag[], blurb]
 *   happening: [kind, months, title, meta, body, spotKey?]
 *   dontMiss:  [kind, months, title, meta, body, spotKey?]
 */
const { STATE_BY_REGION_KEY } = require('../states');

function item(regionKey, slugBase, section, row, i, count) {
  const [kind, months, title, meta, body, place = ''] = row;
  return {
    slug: `${slugBase}-${section === 'happening' ? 'h' : 'd'}${i + 1}`,
    region: regionKey,
    section,
    kind,
    months,
    title,
    meta,
    body,
    place,
    priority: count - i,
  };
}

/** { seasons, spots, items } for one state. */
function state(regionKey, { seasons = [], spots = [], happening = [], dontMiss = [] }) {
  const st = STATE_BY_REGION_KEY.get(regionKey);
  if (!st) throw new Error(`[hubContent] unknown region ${regionKey}`);
  const base = st.code.toLowerCase();
  const spotKeys = new Set(spots.map((s) => s[0]));
  const rows = [
    ...happening.map((r, i) => item(regionKey, base, 'happening', r, i, happening.length)),
    ...dontMiss.map((r, i) => item(regionKey, base, 'dontMiss', r, i, dontMiss.length)),
  ];
  for (const r of rows) {
    if (r.place && !spotKeys.has(r.place)) throw new Error(`[hubContent] ${r.slug}: unknown spot ${r.place}`);
  }
  return {
    seasons: seasons.map(([months, icon, label], i) => ({
      slug: `${base}-s${i + 1}`,
      region: regionKey,
      months,
      icon,
      label,
    })),
    spots: spots.map(([key, name, places, blurb], i) => ({ key, region: regionKey, name, places, blurb, rank: i + 1 })),
    items: rows,
  };
}

/** Merge many states into one source ({ seasons, spots, items }). */
function states(map) {
  const parts = Object.entries(map).map(([key, data]) => state(key, data));
  return {
    seasons: parts.flatMap((p) => p.seasons),
    spots: parts.flatMap((p) => p.spots),
    items: parts.flatMap((p) => p.items),
  };
}

const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const YEAR = [];

module.exports = { states, ALL, YEAR };
