const mongoose = require('mongoose');

/** In-app notifications (the Inbox → Notifications tab). */
const notificationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }, // recipient
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // who did it (none for system)
    type: {
      type: String,
      enum: [
        'like',
        'comment',
        'comment_reply', // someone replied to your comment
        'comment_like', // grouped: "Riya and 3 others liked your comment"
        'follow',
        'booking',
        'milestone',
        'trending',
        'new_booking',
        'booking_cancelled',
        'rate_trip',
        'traveller_cancelled',
        'stay_cancelled', // the host cancelled your stay ("… Full refund of ₹X is on its way.")
        'stay_refunded', // a cancelled stay's refund went through (full sentence in text)
        'rating_reply',
        // Group trip plans
        'plan_joined',
        'plan_item_added',
        'plan_decided',
        'plan_removed',
        'plan_poll', // a vote was started in a plan
        'pass_joined', // a co-traveller joined your booking's pass
        'qotd_mention', // someone @mentioned you in the Question-of-the-day discussion
      ],
      required: true,
    },
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    booking: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' }, // rate_trip: which trip to rate
    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan' }, // plan_*: which group plan
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'DailyQuestion' }, // qotd_mention: which discussion
    text: { type: String, maxlength: 200, default: '' }, // comment preview / booking title
    read: { type: Boolean, default: false },

    // ── Grouped notifications (likes, follows), see grouped.js ──
    // One row stands for many people: "Riya and 24 others liked your tape".
    groupKey: { type: String }, // e.g. "like:<reelId>"; unset = an ordinary one-off notification
    count: { type: Number, default: 1 }, // how many people the row stands for
    actors: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], // the latest few, newest first
    pushedTier: { type: Number, default: 0 }, // highest threshold (1, 10, 25…) already pushed

    // When something last happened. A group is bumped to the top of the
    // inbox on new activity, so the list sorts by this, not by createdAt.
    lastActivityAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
notificationSchema.index({ user: 1, lastActivityAt: -1 }); // the inbox list
// At most one row per group per person; ordinary notifications have no groupKey.
notificationSchema.index(
  { user: 1, groupKey: 1 },
  { unique: true, partialFilterExpression: { groupKey: { $type: 'string' } } }
);
notificationSchema.index({ user: 1, createdAt: -1 });
notificationSchema.index({ user: 1, read: 1 });
notificationSchema.index({ reel: 1, type: 1, createdAt: -1 });
// Old notifications clean themselves up after 90 days.
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });

module.exports = mongoose.model('Notification', notificationSchema);
