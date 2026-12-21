/**
 * One-off repair for notification paging: rows saved before grouping
 * existed have no `lastActivityAt`, the column the inbox now pages by
 * (see shared/cursor.js). Without it they'd only ever show on the first
 * page. This copies their `createdAt` into it. Safe to re-run (only fills
 * blanks).
 *
 *   node scripts/backfill-notification-activity.js --dry-run   # count only
 *   node scripts/backfill-notification-activity.js             # apply
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Notification = require('../src/modules/notifications/notification.model');

const missing = { $or: [{ lastActivityAt: { $exists: false } }, { lastActivityAt: null }] };

(async () => {
  const dry = process.argv.includes('--dry-run');
  await connectDB();
  const count = await Notification.countDocuments(missing);
  console.log(`${count} notification(s) without lastActivityAt`);
  if (!dry && count) {
    // Pipeline update: set it from the row's own createdAt, in one command.
    const res = await Notification.updateMany(missing, [{ $set: { lastActivityAt: '$createdAt' } }], {
      updatePipeline: true,
    });
    console.log(`updated ${res.modifiedCount}`);
  }
  console.log(dry ? 'Dry run: nothing changed.' : 'Done.');
  await mongoose.disconnect();
  process.exit(0);
})();
