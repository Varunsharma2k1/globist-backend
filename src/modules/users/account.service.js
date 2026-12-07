/**
 * Account deletion. Removes the person and what they created; keeps
 * bookings/payments (needed for accounting and tax records) but they no
 * longer point at a live account.
 */
const logger = require('../../infra/logger');
const User = require('./user.model');
const Follow = require('./follow.model');
const Reel = require('../reels/reel.model');
const Review = require('../reviews/review.model'); // old agency comments (removed feature), cleaned up on delete
const sessions = require('../auth/session.service');
const communities = require('../communities/communities.service');
const ratings = require('../reviews/ratings.service');
const feed = require('../feed/feed.service');

async function deleteAccount(userId) {
  // Sign out everywhere first, so no device keeps a working session.
  await sessions.revokeAllForUser(userId, { reason: 'user_deleted' });
  // Take their tapes out of the Redis feed (needs ids + dates, so read them first).
  const ownReels = await Reel.find({ user: userId }).select('_id createdAt').lean();
  const [reels, follows, reviews] = await Promise.all([
    Reel.deleteMany({ user: userId }),
    Follow.deleteMany({ $or: [{ follower: userId }, { following: userId }] }),
    Review.deleteMany({ user: userId }),
  ]);
  await feed.onReelsRemoved(ownReels);
  await communities.removeUserData(userId);
  await ratings.removeUserRatings(userId);
  await User.deleteOne({ _id: userId });
  logger.info('account deleted', {
    userId: String(userId),
    reels: reels.deletedCount,
    follows: follows.deletedCount,
    reviews: reviews.deletedCount,
  });
}

module.exports = { deleteAccount };
