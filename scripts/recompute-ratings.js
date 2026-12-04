/**
 * Replace every agency's rating / reviewCount with the real numbers from
 * trip ratings (seed data shipped made-up ones). Agencies nobody has rated
 * yet go to 0 ("No ratings yet").
 *
 *   node scripts/recompute-ratings.js        # preview
 *   node scripts/recompute-ratings.js --yes  # write
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Rating = require('../src/modules/reviews/rating.model');
const { recompute } = require('../src/modules/reviews/ratings.service');

(async () => {
  await connectDB();
  const write = process.argv.includes('--yes');
  const agencies = await Agency.find().select('name rating reviewCount').lean();
  for (const a of agencies) {
    const rows = await Rating.find({ agency: a._id, hidden: false }).select('stars').lean();
    const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.stars, 0) / rows.length) * 10) / 10 : 0;
    const changed = avg !== a.rating || rows.length !== a.reviewCount;
    console.log(`${changed ? '→' : ' '} ${a.name}: ${a.rating} (${a.reviewCount}) => ${avg} (${rows.length})`);
    if (write && changed) await recompute(a._id);
  }
  console.log(write ? '\nDone.' : '\nPreview only. Run with --yes to write.');
  await mongoose.disconnect();
})();
