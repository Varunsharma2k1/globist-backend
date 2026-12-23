/**
 * Location suggestions for the "Destination / Location" box on Post Tape,
 * shown while the user types (like Instagram's "Add location").
 *
 *   suggest(q) -> [{ label, name, subtitle, tapes }]
 *     label    = what goes into the box ("Manali, Himachal Pradesh")
 *     name     = the place on its own ("Manali")          - bold line
 *     subtitle = the state ("Himachal Pradesh")           - grey line
 *     tapes    = how many tapes are already tagged there  (0 if none)
 *
 * Where suggestions come from, cheapest first:
 *   1. places people already tagged on tapes (livePlaces, cached 30 s)
 *   2. the built-in gazetteer (55 well-known places) + cities.json (major
 *      cities and towns, so a business can pick its city), in memory
 *   3. Google Places autocomplete, only when GOOGLE_MAPS_API_KEY is set and
 *      1 + 2 found fewer than `limit` (cached a day per query)
 * So with no Google key it still works, instantly and for free.
 *
 * Picking a suggestion also helps the live map: the label is written the
 * same way every time, so "Manali", "manali " and "Manali HP" stop being
 * three different spellings.
 */
const env = require('../../config/env');
const logger = require('../../infra/logger');
const { remember } = require('../../infra/redis');
const maps = require('../../integrations/maps');
const GAZETTEER = require('./gazetteer.json');
// Major Indian cities and towns (name + state), for suggestions only (no map pins).
const CITIES = require('./cities.json');
const places = require('./places.service');

const DEFAULT_LIMIT = 8;

// "Spiti (Kaza)" -> "spitikaza": compare letters only, so spaces/case/commas don't matter.
const letters = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z]/g, '');

// Every word of a name, as letters ("Valley of Flowers" -> ["valley", "of", "flowers"]).
const words = (s) =>
  String(s || '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);

/**
 * How well a place matches what was typed. Lower is better; null = no match.
 *   0  the name starts with it        ("man"  -> Manali)
 *   1  a word in the name starts with it ("kaza" -> Spiti (Kaza))
 *   2  the state starts with it       ("himachal" -> every HP place)
 */
function matchRank(place, q) {
  if (!q) return 0;
  if (letters(place.name).startsWith(q)) return 0;
  if (words(place.name).some((w) => w.startsWith(q))) return 1;
  if (letters(place.subtitle).startsWith(q)) return 2;
  return null;
}

/** Places already tagged on tapes + the gazetteer, merged by name. */
async function knownPlaces() {
  const byName = new Map();
  const add = (name, stateCode, tapes) => {
    const key = letters(name);
    if (!key) return;
    const existing = byName.get(key);
    if (existing) {
      existing.tapes += tapes;
      return;
    }
    const subtitle = places.stateName(stateCode) || '';
    byName.set(key, {
      label: subtitle ? `${name}, ${subtitle}` : name,
      name,
      subtitle,
      tapes,
    });
  };

  // Tagged places first, so their spelling wins over the gazetteer's.
  let live = [];
  try {
    live = await places.livePlaces(); // [{ name, state, count }]
  } catch (err) {
    logger.warn('[places] suggest: live places unavailable', { err: err.message });
  }
  live.forEach((p) => add(p.name, p.state, p.count));
  GAZETTEER.forEach((g) => add(g.name, g.state, 0));
  CITIES.forEach((c) => add(c.name, c.state, 0));
  return [...byName.values()];
}

/** Google Places predictions, shaped like our suggestions. [] on any problem. */
async function googleSuggestions(q) {
  if (!env.features.maps) return [];
  try {
    const data = await remember(`places:${q.toLowerCase()}`, 86400, () => maps.autocomplete(q));
    return (data.predictions || []).map((p) => {
      // "Orchha, Madhya Pradesh, India" -> name "Orchha", subtitle "Madhya Pradesh"
      const parts = String(p.description || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s !== 'India');
      const name = p.structured_formatting?.main_text || parts[0] || '';
      const subtitle = parts[parts.length - 1] === name ? '' : parts[parts.length - 1] || '';
      return { label: subtitle ? `${name}, ${subtitle}` : name, name, subtitle, tapes: 0 };
    });
  } catch (err) {
    logger.warn('[places] suggest: google autocomplete failed', { err: err.message });
    return [];
  }
}

async function suggest(rawQuery, { limit = DEFAULT_LIMIT } = {}) {
  // Only the part before the first comma matters: "Manali, Him" -> "manali".
  const q = letters(String(rawQuery || '').split(',')[0]).slice(0, 60);

  const ranked = (await knownPlaces())
    .map((place) => ({ place, rank: matchRank(place, q) }))
    .filter((x) => x.rank !== null)
    .sort(
      (a, b) =>
        a.rank - b.rank || // better match first
        b.place.tapes - a.place.tapes || // then the most-tagged places
        a.place.name.localeCompare(b.place.name) // then A-Z
    )
    .map((x) => x.place);

  const results = ranked.slice(0, limit);

  // Not enough from our own list? Ask Google (if configured) for the rest.
  if (results.length < limit && q.length >= 2) {
    const seen = new Set(results.map((r) => letters(r.name)));
    for (const g of await googleSuggestions(String(rawQuery).trim())) {
      if (results.length >= limit) break;
      if (!g.name || seen.has(letters(g.name))) continue;
      seen.add(letters(g.name));
      results.push(g);
    }
  }
  return results;
}

module.exports = { suggest, _internal: { matchRank, letters } };
