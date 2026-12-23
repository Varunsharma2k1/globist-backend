/**
 * Live stays grouped by state, for Home's "Hostels & stays" cards:
 * [{ name: 'Himachal Pradesh', count: 14, places: [{ name: 'Old Manali', count: 6 }, …] }]
 *
 * The state is the region the stay is linked to (like trips); for older stays
 * without one, the last part of `location` ("Old Manali, Himachal Pradesh"),
 * matched to a fixed list of Indian states / UTs so spellings like
 * "HP" or "Uttrakhand" land in the same group. Locations with no known state
 * are left out (they still show in search). Cached 5 min.
 */
const { remember } = require('../../infra/redis');
const { isPublicAgency } = require('../trips/trips.service');
const { Stay } = require('./stay.models');

const AGENCY = 'name isVerified owner';

const STATES = [
  'Andaman and Nicobar Islands',
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chandigarh',
  'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jammu and Kashmir',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Ladakh',
  'Lakshadweep',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Puducherry',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
];
const key = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z]/g, '');
const ALIASES = {
  hp: 'Himachal Pradesh',
  himachal: 'Himachal Pradesh',
  uk: 'Uttarakhand',
  uttrakhand: 'Uttarakhand',
  uttaranchal: 'Uttarakhand',
  jk: 'Jammu and Kashmir',
  kashmir: 'Jammu and Kashmir',
  newdelhi: 'Delhi',
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  up: 'Uttar Pradesh',
  mp: 'Madhya Pradesh',
};
const BY_KEY = new Map([...STATES.map((s) => [key(s), s]), ...Object.entries(ALIASES)]);

/** "Old Manali, Himachal Pradesh" → { state: 'Himachal Pradesh', place: 'Old Manali' }. */
function splitLocation(location) {
  const parts = String(location || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  // Look from the end ("…, Himachal Pradesh, India" works too).
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const state = BY_KEY.get(key(parts[i]));
    if (state) return { state, place: i > 0 ? parts[0] : '' };
  }
  return { state: null, place: parts[0] || '' };
}

const MAX_PLACES = 20;

async function states() {
  return remember('stays:states:v2', 300, async () => {
    const stays = await Stay.find({ status: 'live' })
      .select('location agency region')
      .populate('agency', AGENCY)
      .populate('region', 'name')
      .limit(5000)
      .lean();
    const groups = new Map(); // state -> { count, places: Map }
    for (const s of stays) {
      if (!isPublicAgency(s.agency)) continue;
      // Same as trips: the state is the region the stay is linked to (worked
      // out from its location when it's saved); older stays fall back to
      // reading the state from the location text.
      const parsed = splitLocation(s.location);
      const state = s.region?.name || parsed.state;
      const place = parsed.place.toLowerCase() === String(state).toLowerCase() ? '' : parsed.place;
      if (!state) continue;
      const g = groups.get(state) || { count: 0, places: new Map() };
      g.count += 1;
      if (place) g.places.set(place, (g.places.get(place) || 0) + 1);
      groups.set(state, g);
    }
    const byCount = (a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]));
    return [...groups]
      .map(([name, g]) => [name, g.count, g.places])
      .sort(byCount)
      .map(([name, count, places]) => ({
        name,
        count,
        places: [...places]
          .sort(byCount)
          .slice(0, MAX_PLACES)
          .map(([p, c]) => ({ name: p, count: c })),
      }));
  });
}

module.exports = { states, splitLocation };
