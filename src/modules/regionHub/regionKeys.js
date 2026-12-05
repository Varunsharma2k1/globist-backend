/**
 * Region identity for the hub: a stable URL key ("himachal-pradesh") and the
 * map state code places and tapes are tagged with ("HP"). Regions created
 * before these fields existed get them derived from their name, so old data
 * keeps working without a migration. States without a Region row resolve
 * from the state list (states.js).
 */
const mongoose = require('mongoose');
const Region = require('../trips/region.model');
const { HttpError } = require('../../shared/http');
const { STATES, STATE_BY_REGION_KEY } = require('./states');

const slugify = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

// Region key -> state code used by places (see places/gazetteer.json).
const STATE_BY_KEY = Object.fromEntries(STATES.map((st) => [st.key, st.code]));

/** A region document (lean) with `key` and `stateCode` always filled. */
function withKeys(region) {
  if (!region) return null;
  const key = region.key || slugify(region.name);
  return { ...region, key, stateCode: region.stateCode || STATE_BY_KEY[key] || null };
}

/** Finds a region by Mongo id or key ("himachal-pradesh"); 404 if unknown. */
async function resolveRegion(idOrKey) {
  const raw = String(idOrKey || '').trim();
  if (!raw || raw.length > 80) throw new HttpError(404, 'Region not found');
  let region = null;
  if (mongoose.isValidObjectId(raw)) region = await Region.findById(raw).lean();
  if (!region) {
    const key = slugify(raw);
    region = await Region.findOne({ key }).lean();
    // Older rows have no key: match on the slug of their name.
    if (!region) {
      const all = await Region.find({}, 'name key stateCode').lean();
      const hit = all.find((r) => slugify(r.name) === key);
      if (hit) region = await Region.findById(hit._id).lean();
    }
  }
  if (!region) {
    // Every state has a hub, even with no Region row (no trips there yet).
    const state = STATE_BY_REGION_KEY.get(slugify(raw));
    if (!state) throw new HttpError(404, 'Region not found');
    return { _id: null, key: state.key, name: state.name, stateCode: state.code, subLocations: [] };
  }
  return withKeys(region);
}

module.exports = { slugify, resolveRegion, withKeys, STATE_BY_KEY };
