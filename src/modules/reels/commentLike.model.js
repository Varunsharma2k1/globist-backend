const mongoose = require('mongoose');

/** One row per (user, comment) like. The unique index makes double-likes impossible. */
const commentLikeSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    comment: { type: mongoose.Schema.Types.ObjectId, ref: 'ReelComment', required: true },
  },
  { timestamps: true }
);
commentLikeSchema.index({ user: 1, comment: 1 }, { unique: true });
commentLikeSchema.index({ comment: 1, createdAt: -1 }); // newest likers (grouped notification)

module.exports = mongoose.model('CommentLike', commentLikeSchema);
