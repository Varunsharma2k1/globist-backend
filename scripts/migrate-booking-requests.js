/**
 * One-time move to WhatsApp booking (safe to re-run). Dry run by default.
 *
 *   node scripts/migrate-booking-requests.js           # shows what would change
 *   node scripts/migrate-booking-requests.js --apply   # does it
 *
 * 1. (BOOKING_MODE=whatsapp only) Unpaid in-app bookings ('pending', waiting on
 *    Razorpay) can never be paid any more: they become 'expired' and their
 *    seats go back on sale.
 * 2. Every trip booking gets a booking code (TT-XXXXXX) to quote on WhatsApp.
 * 3. Tape slots: every tape already tagged to a booking uses its poster's
 *    slot; a booking whose tagged tape was deleted (tapeUsedAt) uses the booker's.
 * 4. Each user's old points balance (User.referralPoints) becomes one
 *    'adjust' line in the points ledger (available), and the old field is zeroed.
 *
 * 'confirmed' and 'completed' bookings keep their status.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../src/config/env');
const { connectDB } = require('../src/infra/mongo');
const Booking = require('../src/modules/booking/booking.model');
const seats = require('../src/modules/booking/seats');
const { newCode } = require('../src/modules/booking/requests.service');
const User = require('../src/modules/users/user.model');
const Reel = require('../src/modules/reels/reel.model');
const PointsEntry = require('../src/modules/points/points.model');

const apply = process.argv.includes('--apply');

async function giveCode(id) {
  for (let i = 0; i < 5; i++) {
    try {
      // Only if it still has none: a second run (or a racing one) never overwrites.
      const r = await Booking.updateOne({ _id: id, code: { $in: [null, ''] } }, { $set: { code: newCode() } });
      return r.modifiedCount;
    } catch (err) {
      if (err.code !== 11000) throw err; // code clash: try another
    }
  }
  throw new Error(`Could not find a free code for booking ${id}`);
}

(async () => {
  await connectDB();
  await Booking.syncIndexes(); // the unique index on code must exist first
  console.log(`Booking mode: ${env.booking.mode}${apply ? '' : '   (dry run: add --apply to change anything)'}\n`);

  let expired = 0;
  if (env.booking.mode === 'whatsapp') {
    for await (const b of Booking.find({ status: 'pending' }).cursor()) {
      expired++;
      if (!apply) continue;
      const done = await Booking.updateOne(
        { _id: b._id, status: 'pending' },
        { $set: { status: 'expired' }, $unset: { holdExpiresAt: 1 } }
      );
      if (done.modifiedCount) await seats.release(b);
    }
  }

  let coded = 0;
  const noCode = { $or: [{ code: { $exists: false } }, { code: null }, { code: '' }] };
  for await (const b of Booking.find(noCode).select('_id').lean().cursor()) {
    coded += apply ? await giveCode(b._id) : 1;
  }

  // 3. Tape slots from tagged tapes, then from tapeUsedAt.
  let slots = 0;
  for await (const r of Reel.find({ booking: { $ne: null } })
    .select('_id user booking createdAt')
    .lean()
    .cursor()) {
    const filter = { _id: r.booking, 'tapeSlots.user': { $ne: r.user } };
    if (!apply) {
      slots += (await Booking.exists(filter)) ? 1 : 0;
      continue;
    }
    const res = await Booking.updateOne(filter, {
      $push: { tapeSlots: { user: r.user, reel: r._id, usedAt: r.createdAt } },
    });
    slots += res.modifiedCount;
  }
  for await (const b of Booking.find({ tapeUsedAt: { $ne: null }, 'tapeSlots.0': { $exists: false } })
    .select('_id user tapeUsedAt')
    .lean()
    .cursor()) {
    slots += 1;
    if (apply)
      await Booking.updateOne(
        { _id: b._id, 'tapeSlots.0': { $exists: false } },
        { $push: { tapeSlots: { user: b.user, usedAt: b.tapeUsedAt } } }
      );
  }

  // 4. Old wallet balances into the ledger (unique index: once per user).
  await PointsEntry.syncIndexes();
  let wallets = 0;
  for await (const u of User.find({ referralPoints: { $gt: 0 } })
    .select('_id referralPoints')
    .lean()
    .cursor()) {
    wallets += 1;
    if (!apply) continue;
    try {
      await PointsEntry.create({
        user: u._id,
        type: 'adjust',
        points: u.referralPoints,
        status: 'available',
        reason: 'wallet_migration',
      });
    } catch (err) {
      if (err.code !== 11000) throw err; // already moved on an earlier run
    }
    await User.updateOne({ _id: u._id, referralPoints: u.referralPoints }, { $set: { referralPoints: 0 } });
  }

  const verb = apply ? '' : 'would be ';
  console.log(`✓ ${expired} unpaid in-app bookings ${verb}expired (seats released).`);
  console.log(`✓ ${coded} bookings ${verb}given a booking code.`);
  console.log(`✓ ${slots} tape slots ${verb}filled from existing tagged tapes.`);
  console.log(`✓ ${wallets} wallet balances ${verb}moved into the points ledger.`);
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
