const mongoose = require('mongoose');

/**
 * A comment on a tape, or a reply to one.
 *
 * Replies are ONE level deep, like Instagram: a reply always points at a
 * top-level comment (`parent`). Replying to a reply joins the same thread.
 */
const commentSchema = new mongoose.Schema(
  {
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel', required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, minlength: 1, maxlength: 500 },

    // Set on replies only: the top-level comment of the thread. null/missing = top-level.
    parent: { type: mongoose.Schema.Types.ObjectId, ref: 'ReelComment', default: null },
    replyCount: { type: Number, default: 0 }, // top-level only: how many replies
    likes: { type: Number, default: 0 }, // changes only when a CommentLike row is really added/removed

    // Made by the app for each new comment. If the app retries a POST (bad
    // signal, timeout), the server finds this and returns the SAME comment
    // instead of saving a duplicate (idempotency).
    clientId: { type: String, maxlength: 64 },
  },
  { timestamps: true }
);
commentSchema.index({ reel: 1, createdAt: -1 }); // counting a tape's comments (flush)
commentSchema.index({ reel: 1, parent: 1, createdAt: -1, _id: -1 }); // a tape's top-level comments, newest first
commentSchema.index({ parent: 1, createdAt: 1, _id: 1 }); // a thread's replies, oldest first
commentSchema.index(
  { user: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } }
);

module.exports = mongoose.model('ReelComment', commentSchema);
