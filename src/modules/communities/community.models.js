const mongoose = require('mongoose');
const { Schema } = mongoose;
const ref = (name) => ({ type: Schema.Types.ObjectId, ref: name, required: true });

/**
 * Moderation state, shared by posts and comments:
 *   visible : everyone sees it (the default)
 *   hidden  : too many reports or downvotes; only the author sees it, marked
 *             "under review", until a moderator looks at it
 *   removed : the author deleted it (or a moderator removed it); nobody sees it.
 *             The row is kept so reports and history still make sense.
 * Rows saved before this field existed have no status: treat them as visible.
 */
const STATUSES = ['visible', 'hidden', 'removed'];
const moderation = {
  status: { type: String, enum: STATUSES, default: 'visible' },
  reportCount: { type: Number, default: 0 }, // distinct people who reported it
  // When a moderator reviewed it and put it back. From then on reports and
  // downvotes no longer hide it by themselves (a moderator has looked).
  approvedAt: { type: Date, default: null },
};

/** A user's membership of one community (communities are identified by slug). */
const memberSchema = new Schema(
  { user: ref('User'), community: { type: String, required: true } },
  { timestamps: true }
);
memberSchema.index({ user: 1, community: 1 }, { unique: true });
memberSchema.index({ community: 1 });

/**
 * Post types. Communities are for trip planning, so each kind of post
 * carries the details that kind needs:
 *   question   : "Is Kedarkantha doable in March?" The asker can pick a best answer.
 *   buddy      : "Join my trip": a TripTape trip and date. Others book that date; once booked they can message
 *                the author (see communities.joinTrip.js).
 *   conditions : "Road to Chandratal closed today." A place; it leaves the feed
 *                after 72 hours, because old conditions mislead.
 *   report     : a trip write-up, with proof: a completed booking or your own tape
 *                from the region (see communities.trust.js).
 * Posts saved before types existed have no `type`: the app treats them as questions.
 */
const POST_TYPES = ['question', 'buddy', 'conditions', 'report'];

const postSchema = new Schema(
  {
    community: { type: String, required: true },
    user: ref('User'),
    type: { type: String, enum: POST_TYPES, default: 'question' },
    title: { type: String, required: true },
    body: { type: String, default: '' },
    // Up to 4 photo URLs on the CDN (see communities.photos.js). Only the URL
    // is stored here; the files live in the media bucket.
    photos: {
      type: [String],
      default: undefined, // no empty list saved on posts without photos
      validate: [(list) => !list || list.length <= 4, 'Up to 4 photos per post'],
    },
    // Older app builds show this as a chip; new posts get their type's name here.
    flair: { type: String, default: '' },

    // question: the comment the asker marked as the best answer
    acceptedComment: { type: Schema.Types.ObjectId, ref: 'CommunityComment', default: null },

    // buddy ("Join my trip"): the TripTape trip and date they want company for
    // (see communities.joinTrip.js). Older posts have no trip, only dates.
    buddy: {
      trip: { type: Schema.Types.ObjectId, ref: 'Trip' },
      tripName: String, // saved so the feed needs no lookup
      startDate: Date,
      endDate: Date,
      spots: Number, // older posts only: how many more people they wanted
      budget: String, // older posts only: free text, e.g. "₹15-20k each"
      requestedBy: [{ type: Schema.Types.ObjectId, ref: 'User' }], // who tapped "Request to join" (private)
    },

    // report: the proof it was attached with. `label` (the trip's title or the
    // tape's place) is saved here so the feed can show it without extra lookups.
    proof: {
      kind: { type: String, enum: ['booking', 'tape'] },
      booking: { type: Schema.Types.ObjectId, ref: 'Booking' }, // private: never sent to the app
      reel: { type: Schema.Types.ObjectId, ref: 'Reel' },
      label: String,
    },

    // buddy and conditions: where
    place: { type: String, default: '' },
    // conditions: 72 h after posting. buddy: the day after the trip starts.
    // After this the post leaves the feed (it is not deleted).
    expiresAt: { type: Date, default: null },

    pinned: { type: Boolean, default: false }, // a moderator pinned it to the top of the feed
    score: { type: Number, default: 0 }, // baseScore + ups - downs, recounted on every vote
    // Where the post sits in the Trending feed: its posting time, moved later
    // by its votes (see communities.trending.js). Recounted with the score.
    trendingAt: { type: Date, default: null },
    // Starter posts only (communities.starter.js): which one it is, and the
    // score it started with. Real votes are counted on top of baseScore.
    starterKey: { type: String },
    baseScore: { type: Number, default: 0 },
    commentCount: { type: Number, default: 0 }, // visible comments only
    ...moderation,
  },
  { timestamps: true }
);
postSchema.index({ community: 1, createdAt: -1 }); // the New feed
postSchema.index({ community: 1, trendingAt: -1 }); // the Trending feed
postSchema.index({ community: 1, type: 1, createdAt: -1 }); // the feed filtered by type
postSchema.index({ starterKey: 1 }, { unique: true, sparse: true }); // each starter post once

const commentSchema = new Schema(
  {
    post: ref('CommunityPost'),
    user: ref('User'),
    text: { type: String, required: true },
    ...moderation,
  },
  { timestamps: true }
);
commentSchema.index({ post: 1, createdAt: 1 });

/** One vote per user per post: +1 or -1 (removing a vote deletes the row). */
const voteSchema = new Schema(
  { post: ref('CommunityPost'), user: ref('User'), value: { type: Number, enum: [1, -1], required: true } },
  { timestamps: true }
);
voteSchema.index({ user: 1, post: 1 }, { unique: true });

/**
 * "This post/comment is fake, spam, unsafe…". Exactly one of `post` or
 * `comment` is set. One report per person per item: reporting again changes
 * nothing, so one angry user can't hide a post alone.
 */
const REPORT_REASONS = ['fake', 'spam', 'unsafe', 'wrong-info', 'other'];
const reportSchema = new Schema(
  {
    user: ref('User'),
    post: { type: Schema.Types.ObjectId, ref: 'CommunityPost' },
    comment: { type: Schema.Types.ObjectId, ref: 'CommunityComment' },
    reason: { type: String, enum: REPORT_REASONS, required: true },
  },
  { timestamps: true }
);
// A missing post/comment is indexed as null, so this covers both kinds.
reportSchema.index({ user: 1, post: 1, comment: 1 }, { unique: true });

// ---------------------------------------------------------------------------
// Moderation (communities.moderation.js)
// ---------------------------------------------------------------------------

/** Who moderates which community. Added with scripts/community-moderator.js. */
const moderatorSchema = new Schema(
  { user: ref('User'), community: { type: String, required: true } },
  { timestamps: true }
);
moderatorSchema.index({ community: 1, user: 1 }, { unique: true });

/**
 * A user banned from posting and commenting in one community. Kept apart
 * from membership, so leaving and joining again doesn't lift it.
 */
const banSchema = new Schema(
  {
    user: ref('User'),
    community: { type: String, required: true },
    by: ref('User'), // the moderator
    reason: { type: String, default: '' },
  },
  { timestamps: true }
);
banSchema.index({ community: 1, user: 1 }, { unique: true });

/** Every moderator action, so there is a record of who did what. */
const MOD_ACTIONS = ['pin', 'unpin', 'restore', 'remove', 'ban', 'unban'];
const modActionSchema = new Schema(
  {
    moderator: ref('User'),
    community: { type: String, required: true },
    action: { type: String, enum: MOD_ACTIONS, required: true },
    post: { type: Schema.Types.ObjectId, ref: 'CommunityPost' },
    comment: { type: Schema.Types.ObjectId, ref: 'CommunityComment' },
    target: { type: Schema.Types.ObjectId, ref: 'User' }, // the user banned / unbanned
  },
  { timestamps: true }
);
modActionSchema.index({ community: 1, createdAt: -1 });

module.exports = {
  CommunityModerator: mongoose.model('CommunityModerator', moderatorSchema),
  CommunityBan: mongoose.model('CommunityBan', banSchema),
  CommunityModAction: mongoose.model('CommunityModAction', modActionSchema),
  POST_TYPES,
  STATUSES,
  REPORT_REASONS,
  CommunityReport: mongoose.model('CommunityReport', reportSchema),
  CommunityMember: mongoose.model('CommunityMember', memberSchema),
  CommunityPost: mongoose.model('CommunityPost', postSchema),
  CommunityComment: mongoose.model('CommunityComment', commentSchema),
  CommunityVote: mongoose.model('CommunityVote', voteSchema),
};
