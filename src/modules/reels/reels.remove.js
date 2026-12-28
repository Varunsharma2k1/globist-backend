/**
 * Deleting tapes, everywhere they live:
 *   MongoDB   the reel, its likes, comments (+ their likes), notifications
 *             about it, and a region's hero spot if it held it
 *   Redis     the feed index, its cached card, the trending list
 *   Storage   every processed file (media bucket, reels/<id>/...) and the
 *             original upload (raw bucket, rawKey) — R2, or local disk in dev
 *
 * Only the owner can delete (the filter includes their id; anyone else gets
 * the same 404 as a missing tape). Used by "Delete this tape" and by account
 * deletion.
 *
 * A tape that was tagged from a booking keeps that booking "used" (tapeUsedAt):
 * the reward was earned once, so delete + post again can't earn it twice.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const logger = require('../../infra/logger');
const storage = require('../../infra/storage');
const { cache } = require('../../infra/redis');
const Reel = require('./reel.model');
const Like = require('./like.model');
const Comment = require('./comment.model');
const CommentLike = require('./commentLike.model');

const FIELDS = '_id createdAt rawKey booking stayBooking';

/** Files first listed, then deleted; failures are logged (orphaned files), never surfaced. */
async function removeFiles(reels) {
  await Promise.all(
    reels.map(async (r) => {
      try {
        const keys = await storage.listKeys({ prefix: `reels/${r._id}/`, bucket: 'media' });
        await storage.deleteKeys({ keys, bucket: 'media' });
        if (r.rawKey) await storage.deleteKeys({ keys: [r.rawKey], bucket: 'raw' });
      } catch (err) {
        logger.warn('could not delete tape files', { reelId: String(r._id), err: err.message });
      }
    })
  );
}

/** Removes these reels (lean docs with FIELDS) and everything hanging off them. */
async function removeReels(reels) {
  if (!reels.length) return 0;
  const ids = reels.map((r) => r._id);
  const Notification = require('../notifications/notification.model');
  const Region = require('../trips/region.model');
  const Booking = require('../booking/booking.model');
  const { StayBooking } = require('../stays/stay.models');
  const feed = require('../feed/feed.service');

  const commentIds = (
    await Comment.find({ reel: { $in: ids } })
      .select('_id')
      .lean()
  ).map((c) => c._id);
  const bookingIds = reels.map((r) => r.booking).filter(Boolean);
  const stayBookingIds = reels.map((r) => r.stayBooking).filter(Boolean);
  const now = new Date();
  const [gone] = await Promise.all([
    Reel.deleteMany({ _id: { $in: ids } }),
    Like.deleteMany({ reel: { $in: ids } }),
    Comment.deleteMany({ reel: { $in: ids } }),
    commentIds.length ? CommentLike.deleteMany({ comment: { $in: commentIds } }) : null,
    Notification.deleteMany({ reel: { $in: ids } }),
    Region.updateMany({ heroTape: { $in: ids } }, { $unset: { heroTape: 1 } }),
    bookingIds.length ? Booking.updateMany({ _id: { $in: bookingIds } }, { $set: { tapeUsedAt: now } }) : null,
    stayBookingIds.length
      ? StayBooking.updateMany({ _id: { $in: stayBookingIds } }, { $set: { tapeUsedAt: now } })
      : null,
  ]);
  await require('../points/points.service').voidForReels(ids); // unlocked points stay; pending ones never count
  await feed.onReelsRemoved(reels);
  await cache.del('reels:trending:v1').catch(() => {});
  await removeFiles(reels);
  return gone.deletedCount;
}

/** "Delete this tape": the owner only. */
async function deleteOwnReel(user, reelId) {
  if (typeof reelId !== 'string' || !mongoose.isValidObjectId(reelId)) throw new HttpError(404, 'Tape not found');
  const reel = await Reel.findOne({ _id: reelId, user: user._id }).select(FIELDS).lean();
  if (!reel) throw new HttpError(404, 'Tape not found');
  await removeReels([reel]);
  logger.info('tape deleted', { reelId, user: String(user._id) });
  return { deleted: true, id: reelId };
}

/** Account deletion: all of a person's tapes. */
async function deleteAllReelsOf(userId) {
  return removeReels(await Reel.find({ user: userId }).select(FIELDS).lean());
}

module.exports = { deleteOwnReel, deleteAllReelsOf, removeReels };
