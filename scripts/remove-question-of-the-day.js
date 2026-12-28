/**
 * One-time cleanup after Question of the day was removed (safe to re-run).
 * Dry run by default.
 *
 *   node scripts/remove-question-of-the-day.js           # shows what would go
 *   node scripts/remove-question-of-the-day.js --apply   # deletes it
 *
 * 1. Drops the question collections: dailyquestions, dailyquestionvotes,
 *    dailyquestioncomments (questions, votes and the discussion).
 * 2. Removes every user's old voting streak (User.qotdStreak).
 * 3. Deletes old "mentioned you in the question discussion" notifications.
 *
 * "Did you know?" facts (dailyfacts) are not touched.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');

const apply = process.argv.includes('--apply');
const COLLECTIONS = ['dailyquestions', 'dailyquestionvotes', 'dailyquestioncomments'];

async function main() {
  await connectDB();
  const db = mongoose.connection.db;
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));

  for (const name of COLLECTIONS) {
    if (!existing.has(name)) {
      console.log(`${name}: not there`);
      continue;
    }
    const count = await db.collection(name).countDocuments();
    console.log(`${name}: ${count} documents${apply ? ' → dropped' : ' (would drop)'}`);
    if (apply) await db.collection(name).drop();
  }

  const users = db.collection('users');
  const streaks = await users.countDocuments({ qotdStreak: { $exists: true } });
  console.log(`users with a streak: ${streaks}${apply ? ' → removed' : ' (would remove)'}`);
  if (apply && streaks) await users.updateMany({ qotdStreak: { $exists: true } }, { $unset: { qotdStreak: '' } });

  const notes = db.collection('notifications');
  const mentions = await notes.countDocuments({ type: 'qotd_mention' });
  console.log(`question notifications: ${mentions}${apply ? ' → deleted' : ' (would delete)'}`);
  if (apply && mentions) await notes.deleteMany({ type: 'qotd_mention' });
  // The old link field on other notifications is unused now; clear it too.
  if (apply) await notes.updateMany({ question: { $exists: true } }, { $unset: { question: '' } });

  if (!apply) console.log('\nDry run. Run again with --apply to delete.');
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
