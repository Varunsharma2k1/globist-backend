/**
 * Account deletion. Removes the person and what they created; keeps
 * bookings/payments (needed for accounting and tax records) but they no
 * longer point at a live account.
 */
const logger = require('../../infra/logger');
const User = require('./user.model');
const Follow = require('./follow.model');
const { deleteAllReelsOf } = require('../reels/reels.remove');
const Review = require('../reviews/review.model'); // old agency comments (removed feature), cleaned up on delete
const sessions = require('../auth/session.service');
const communities = require('../communities/communities.service');
const ratings = require('../reviews/ratings.service');

async function deleteAccount(userId) {
  // Sign out everywhere first, so no device keeps a working session.
  await sessions.revokeAllForUser(userId, { reason: 'user_deleted' });
  // Their tapes everywhere: DB, likes/comments, the feed, and the video files in storage.
  const reels = await deleteAllReelsOf(userId);
  const [follows, reviews] = await Promise.all([
    Follow.deleteMany({ $or: [{ follower: userId }, { following: userId }] }),
    Review.deleteMany({ user: userId }),
  ]);
  await communities.removeUserData(userId);
  await ratings.removeUserRatings(userId);
  await User.deleteOne({ _id: userId });
  logger.info('account deleted', {
    userId: String(userId),
    reels,
    follows: follows.deletedCount,
    reviews: reviews.deletedCount,
  });
}

module.exports = { deleteAccount };
