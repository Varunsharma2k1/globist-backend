/**
 * Point stored media links at a new address, e.g. after connecting a custom
 * domain to the R2 media bucket (which, unlike *.r2.dev, goes through
 * Cloudflare's cache).
 *
 * Reels, avatars and trip photos store full URLs, so changing CDN_BASE_URL
 * only affects NEW uploads. This rewrites the old ones:
 *
 *   reels   mediaUrl, hlsUrl, thumbnailUrl
 *   users   avatar
 *   trips   photos[]
 *
 * Usage (set CDN_BASE_URL to the new address first):
 *   node scripts/rewrite-media-host.js --from https://pub-xxxx.r2.dev           # dry run: counts only
 *   node scripts/rewrite-media-host.js --from https://pub-xxxx.r2.dev --apply   # write
 *
 * Safe to run twice: links already on the new address don't match --from.
 * The files themselves don't move; both addresses serve the same bucket.
 */
const mongoose = require('mongoose');
const env = require('../src/config/env');
const { connectDB } = require('../src/infra/mongo');
const redis = require('../src/infra/redis');
const Reel = require('../src/modules/reels/reel.model');
const User = require('../src/modules/users/user.model');
const Trip = require('../src/modules/trips/trip.model');
const reelCards = require('../src/modules/reels/reelCards');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const trim = (u) => (u || '').replace(/\/+$/, '');

(async () => {
  const from = trim(arg('--from'));
  const to = trim(env.storage.cdnBaseUrl);
  const apply = process.argv.includes('--apply');
  if (!from || !to || from === to) {
    console.log('usage: CDN_BASE_URL=<new> node scripts/rewrite-media-host.js --from <old base URL> [--apply]');
    process.exit(1);
  }
  const swap = (url) => (typeof url === 'string' && url.startsWith(`${from}/`) ? to + url.slice(from.length) : url);
  const starts = { $regex: `^${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/` };

  await connectDB();
  console.log(`${apply ? 'Rewriting' : 'Dry run'}: ${from}  →  ${to}`);

  // Reels
  const reels = await Reel.find({ $or: [{ mediaUrl: starts }, { hlsUrl: starts }, { thumbnailUrl: starts }] })
    .select('mediaUrl hlsUrl thumbnailUrl')
    .lean();
  console.log(`reels:  ${reels.length}`);
  if (apply && reels.length) {
    await Reel.bulkWrite(
      reels.map((r) => ({
        updateOne: {
          filter: { _id: r._id },
          update: { $set: { mediaUrl: swap(r.mediaUrl), hlsUrl: swap(r.hlsUrl), thumbnailUrl: swap(r.thumbnailUrl) } },
        },
      }))
    );
    // The feed's cached cards hold the old links: drop them (rebuilt on next read).
    await reelCards.invalidate(reels.map((r) => r._id));
  }

  // Avatars
  const users = await User.find({ avatar: starts }).select('avatar').lean();
  console.log(`avatars: ${users.length}`);
  if (apply && users.length) {
    await User.bulkWrite(
      users.map((u) => ({ updateOne: { filter: { _id: u._id }, update: { $set: { avatar: swap(u.avatar) } } } }))
    );
  }

  // Trip photos
  const trips = await Trip.find({ photos: starts }).select('photos').lean();
  console.log(`trips:  ${trips.length}`);
  if (apply && trips.length) {
    await Trip.bulkWrite(
      trips.map((t) => ({ updateOne: { filter: { _id: t._id }, update: { $set: { photos: t.photos.map(swap) } } } }))
    );
  }

  console.log(
    apply ? 'Done. Other cached pages pick up the new links as their caches expire.' : 'Nothing written (add --apply).'
  );
  await mongoose.disconnect();
  await redis.close();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
