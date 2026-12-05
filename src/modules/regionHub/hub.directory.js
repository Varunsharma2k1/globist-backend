/**
 * GET /api/regions/directory: every state and UT for the Explore page, with
 * whether trips are live there and how many tapes travellers have posted
 * from it. Real counts only (0 when none). One shared, cached payload.
 *
 * A tape belongs to a state through its location: the geocoded Place's state,
 * or a spot place name (so "Kaza" counts before the geocoder has seen it).
 */
const { remember } = require('../../infra/redis');
const Reel = require('../reels/reel.model');
const Place = require('../places/place.model');
const { Spot } = require('./hub.models');
const { PLAYABLE } = require('./hub.scope');
const { STATES, isLive } = require('./states');

const TTL_SEC = 15 * 60;
const head = (key) => String(key).split(',')[0].trim();

async function tapesByState() {
  const [rows, places, spots] = await Promise.all([
    Reel.aggregate([
      { $match: { ...PLAYABLE, locationKey: { $nin: [null, ''] } } },
      { $group: { _id: '$locationKey', n: { $sum: 1 } } },
    ]),
    Place.find({ status: 'ok', state: { $nin: [null, ''] } }, 'key state').lean(),
    Spot.find({}, 'region places').lean(),
  ]);
  const codeByRegion = new Map(STATES.map((s) => [s.key, s.code]));
  const stateOfKey = new Map(places.map((p) => [p.key, p.state]));
  const stateOfHead = new Map();
  for (const s of spots) for (const p of s.places || []) stateOfHead.set(p, codeByRegion.get(s.region));

  const counts = {};
  for (const r of rows) {
    const code = stateOfKey.get(r._id) || stateOfHead.get(head(r._id));
    if (code) counts[code] = (counts[code] || 0) + r.n;
  }
  return counts;
}

async function computeDirectory() {
  const tapes = await tapesByState();
  return {
    states: STATES.map((s) => ({ ...s, live: isLive(s.key), tapes: tapes[s.code] || 0 })),
  };
}

const getDirectory = () => remember('catalog:v1:hub:directory', TTL_SEC, computeDirectory);

module.exports = { getDirectory, computeDirectory };
