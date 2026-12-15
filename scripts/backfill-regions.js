/**
 * One-off repair: agencies with no region get one from their city text, and
 * trips with no region get their agency's. Safe to re-run (only fills blanks).
 *
 *   node scripts/backfill-regions.js --dry-run   # show what would change
 *   node scripts/backfill-regions.js             # apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Region = require('../src/modules/trips/region.model');
const catalog = require('../src/modules/trips/catalogCache');
const { matchRegion } = require('../src/modules/agencyPortal/regionFromLocation');

const missing = { $or: [{ region: { $exists: false } }, { region: null }] };

(async () => {
  const dry = process.argv.includes('--dry-run');
  await connectDB();
  const regions = await Region.find({}, 'name key subLocations').lean();
  const nameOf = new Map(regions.map((r) => [String(r._id), r.name]));

  for (const a of await Agency.find(missing, 'name location').lean()) {
    const region = matchRegion(a.location, regions);
    console.log(
      `agency  ${a.name} ("${a.location}") -> ${region ? nameOf.get(String(region)) : 'no match, set by hand'}`
    );
    if (region && !dry) await Agency.updateOne({ _id: a._id }, { $set: { region } });
  }

  for (const t of await Trip.find(missing, 'name agency').populate('agency', 'region name').lean()) {
    const region = t.agency?.region;
    console.log(
      `trip    ${t.name} (${t.agency?.name || '?'}) -> ${region ? nameOf.get(String(region)) : 'agency has no region'}`
    );
    if (region && !dry) await Trip.updateOne({ _id: t._id }, { $set: { region } });
  }

  if (!dry) await catalog.clear().catch(() => {});
  console.log(dry ? '\nDry run: nothing changed.' : '\nDone.');
  await mongoose.disconnect();
  process.exit(0);
})();
