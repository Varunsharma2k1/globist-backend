/**
 * Remove specific tapes everywhere: Mongo (with their likes, comments and
 * notifications) AND every cache that can still show them (Redis feed index,
 * feed cards, trending, stats, home). Also sweeps the feed for tapes that
 * were deleted straight in the database but are still cached.
 *
 *   node scripts/remove-reels.js --user "Akshal Rana"        # list that person's tapes
 *   node scripts/remove-reels.js --ids <id>,<id>             # preview these tapes
 *   node scripts/remove-reels.js --ids <id>,<id> --yes       # delete them + clear caches
 *   node scripts/remove-reels.js --sweep --yes               # only clear stale cached tapes
 *
 * Caches live in Redis only when REDIS_URL is set. Without it each server
 * keeps its own in-memory cache, so restart that server (e.g. on Render).
 */
require('dotenv').config();
const mongoose = require('mongoose');
const env = require('../src/config/env');
const User = require('../src/modules/users/user.model');
const Reel = require('../src/modules/reels/reel.model');
const Like = require('../src/modules/reels/like.model');
const ReelComment = require('../src/modules/reels/comment.model');
const Notification = require('../src/modules/notifications/notification.model');
const feed = require('../src/modules/feed/feed.service');
const feedIndex = require('../src/modules/feed/feedIndex');
const redis = require('../src/infra/redis');

const SHARED_KEYS = ['reels:trending:v1', 'reels:stats:v1', 'home:v1:public', 'feed:index:v1:filled'];

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1] || '';
};
const yes = process.argv.includes('--yes');
const line = (r) =>
  `  ${r._id}  ${r.createdAt?.toISOString?.().slice(0, 10) || '-'}  ${r.location || '-'}  "${(r.caption || '').slice(0, 60)}"`;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function listUser(name) {
  const users = await User.find({ name: new RegExp(`^\\s*${escape(name.trim())}\\s*$`, 'i') }, 'name').lean();
  if (!users.length) return console.log(`No account named "${name}".`);
  for (const u of users) {
    const reels = await Reel.find({ user: u._id }, 'caption location createdAt').sort({ createdAt: -1 }).lean();
    console.log(`\n${u.name} (${u._id}) — ${reels.length} tape(s):`);
    reels.forEach((r) => console.log(line(r)));
  }
  console.log('\nPick the ids to remove, then: node scripts/remove-reels.js --ids <id>,<id> --yes');
}

async function removeIds(ids) {
  const valid = ids.filter((id) => mongoose.isValidObjectId(id));
  const reels = await Reel.find({ _id: { $in: valid } }, 'caption location createdAt').lean();
  console.log(`Found ${reels.length} of ${ids.length} tape(s):`);
  reels.forEach((r) => console.log(line(r)));
  if (!yes) return console.log('\nPreview only. Add --yes to delete them.');
  if (!reels.length) return;
  const rid = reels.map((r) => r._id);
  const [likes, comments, notes, gone] = await Promise.all([
    Like.deleteMany({ reel: { $in: rid } }),
    ReelComment.deleteMany({ reel: { $in: rid } }),
    Notification.deleteMany({ reel: { $in: rid } }),
    Reel.deleteMany({ _id: { $in: rid } }),
  ]);
  await feed.onReelsRemoved(reels);
  console.log(
    `\nDeleted ${gone.deletedCount} tape(s), ${likes.deletedCount} likes, ${comments.deletedCount} comments, ${notes.deletedCount} notifications.`
  );
}

/** Feed entries whose tape no longer exists in Mongo → out of the index and card cache. */
async function sweep() {
  const pg = await feedIndex.page(null, env.feed.indexSize);
  if (!pg) return console.log('Feed index not available right now; skipped the sweep.');
  const ids = pg.entries.map((e) => e.id);
  const alive = new Set((await Reel.find({ _id: { $in: ids } }, '_id').lean()).map((r) => String(r._id)));
  const stale = pg.entries.filter((e) => !alive.has(e.id)).map((e) => ({ _id: e.id, createdAt: e.at }));
  console.log(
    `Feed sweep: ${stale.length} stale cached tape(s)${stale.length ? `: ${stale.map((s) => s._id).join(', ')}` : ''}.`
  );
  if (yes && stale.length) await feed.onReelsRemoved(stale);
}

async function main() {
  if (!env.mongo.uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(env.mongo.uri);
  const user = arg('--user');
  const ids = arg('--ids');
  if (user) await listUser(user);
  else if (ids)
    await removeIds(
      ids
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );
  else if (!process.argv.includes('--sweep')) console.log('Use --user "<name>", --ids <id,id> or --sweep.');

  if (yes && (ids || process.argv.includes('--sweep'))) {
    await sweep();
    await redis.cache.del(...SHARED_KEYS);
    console.log(
      env.features.redis ? 'Shared caches cleared.' : 'No REDIS_URL: restart the server to clear its in-memory cache.'
    );
  }
  await mongoose.disconnect();
  await redis.close();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
