/**
 * Works out an agency's region from the city it typed at sign-up (the form
 * has no region picker), e.g. "Mussorie Uttrakhand" -> Uttarakhand. Matches
 * the state's name/key and its known places (Region.subLocations), allowing
 * small typos (one or two letters off on longer words). Returns a Region id
 * or null when nothing matches confidently.
 */
const Region = require('../trips/region.model');

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Levenshtein distance, stopping early once it's over `max`. */
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const allowed = (word) => (word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0);

/** Does the typed text contain `name` (exactly, or one/two letters off per word)? */
function mentions(text, words, name) {
  const n = norm(name);
  if (!n) return false;
  if (` ${text} `.includes(` ${n} `)) return true;
  const parts = n.split(' ');
  // Compare the name against every run of the same number of typed words.
  for (let i = 0; i + parts.length <= words.length; i += 1) {
    const ok = parts.every((p, k) => {
      const w = words[i + k];
      return p === w || (allowed(p) > 0 && distance(w, p, allowed(p)) <= allowed(p));
    });
    if (ok) return true;
  }
  return false;
}

/** Pure matcher (testable): picks the region whose state or place the text names. */
function matchRegion(location, regions) {
  const text = norm(location);
  if (!text) return null;
  const words = text.split(' ');
  // State names first (most reliable), then places.
  const byState = regions.filter(
    (r) => mentions(text, words, r.name) || mentions(text, words, (r.key || '').replace(/-/g, ' '))
  );
  if (byState.length === 1) return byState[0]._id;
  if (byState.length > 1) return null; // ambiguous, leave it for review
  const byPlace = regions.filter((r) => (r.subLocations || []).some((p) => mentions(text, words, p)));
  return byPlace.length === 1 ? byPlace[0]._id : null;
}

async function regionFromLocation(location) {
  if (!norm(location)) return null;
  const regions = await Region.find({}, 'name key subLocations').lean();
  return matchRegion(location, regions);
}

module.exports = { regionFromLocation, matchRegion };
