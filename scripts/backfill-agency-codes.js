/**
 * One-time (safe to re-run): give every business partner its partner ID
 * (Agency.code, e.g. TT-7F3K2Q) and stamp it on its existing trip bookings,
 * stay bookings and affiliated tapes (agencyCode). New records get it
 * automatically when they're created.
 *
 *   node scripts/backfill-agency-codes.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Booking = require('../src/modules/booking/booking.model');
const Reel = require('../src/modules/reels/reel.model');
const { StayBooking } = require('../src/modules/stays/stay.models');

(async () => {
  await connectDB();
  await Agency.syncIndexes(); // the unique index on code must exist first
  const missing = { $or: [{ agencyCode: { $exists: false } }, { agencyCode: null }, { agencyCode: '' }] };
  let given = 0;
  const totals = { bookings: 0, stayBookings: 0, tapes: 0 };

  for await (const a of Agency.find().select('_id code name').lean().cursor()) {
    let code = a.code;
    if (!code) {
      code = await Agency.codeFor(a._id);
      given++;
      console.log(`  ${code}  ${a.name}`);
    }
    const set = { $set: { agencyCode: code } };
    const filter = { agency: a._id, ...missing };
    totals.bookings += (await Booking.updateMany(filter, set)).modifiedCount;
    totals.stayBookings += (await StayBooking.updateMany(filter, set)).modifiedCount;
    totals.tapes += (await Reel.updateMany(filter, set)).modifiedCount;
  }

  console.log(`\n✓ ${given} businesses got a partner ID.`);
  console.log(
    `✓ Stamped: ${totals.bookings} trip bookings, ${totals.stayBookings} stay bookings, ${totals.tapes} tapes.`
  );
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
