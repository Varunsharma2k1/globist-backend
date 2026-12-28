const mongoose = require('mongoose');

/**
 * One chat message. Two kinds:
 *   'text' → a normal message; `text` is required (checked in chat.service).
 *   'reel' → a tape someone shared into the chat; `reel` points at it and
 *            `text` is an optional note ("we HAVE to go here").
 *   'trip' / 'stay' → a trip or a stay shared the same way (`trip` / `stay`).
 *   'image' → a photo; `image.key` is a file in the PRIVATE bucket, sent to
 *            the app as an expiring signed link (never a public URL).
 *            `text` is an optional caption.
 *
 * We store only the reel's id, never a copy of it: if the creator deletes the
 * tape later, the chat shows "Tape unavailable" instead of a stale copy.
 */
const messageSchema = new mongoose.Schema(
  {
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // 'system': a group notice ("Riya made Aman an admin"); `sender` = who did it.
    kind: { type: String, enum: ['text', 'reel', 'trip', 'stay', 'image', 'system'], default: 'text' },
    text: { type: String, default: '', trim: true, maxlength: 4000 },
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    trip: { type: mongoose.Schema.Types.ObjectId, ref: 'Trip' },
    stay: { type: mongoose.Schema.Types.ObjectId, ref: 'Stay' },
    image: {
      key: { type: String },
      width: { type: Number },
      height: { type: Number },
    },
    // Emoji reactions: at most one per person (a new one replaces theirs).
    reactions: {
      type: [
        {
          _id: false,
          user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
          emoji: { type: String, required: true },
        },
      ],
      default: undefined,
    },
    // A reply: a small copy of the message it answers, so the quote draws
    // without loading that message. Wiped if that message is deleted for everyone.
    reply: {
      message: { type: mongoose.Schema.Types.ObjectId },
      sender: { type: mongoose.Schema.Types.ObjectId },
      kind: { type: String },
      text: { type: String, maxlength: 140 },
      deleted: { type: Boolean },
    },
    // Edited by its sender (text only, shortly after sending): "edited" shows.
    editedAt: { type: Date },
    // Deleted for everyone by its sender: the content is wiped (a photo's
    // file too); the app shows "This message was deleted" in its place.
    deletedAt: { type: Date },
    // Deleted for everyone by a group admin (not its sender).
    deletedBy: { type: mongoose.Schema.Types.ObjectId },
    // "Delete for me": hidden only for these people.
    hiddenFor: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    // Client-generated id: lets the app match its optimistic bubble to the
    // saved message, and makes retries idempotent (no duplicate on resend).
    clientId: { type: String },
  },
  { timestamps: true }
);

messageSchema.index({ conversation: 1, createdAt: -1 });
// Retry dedupe: one message per (chat, sender, clientId), but only for
// messages that HAVE a clientId. (A "sparse" compound index still indexed
// messages without one, so a sender's second such message in a chat
// clashed with the first and failed. Partial = ignore them entirely.)
messageSchema.index(
  { conversation: 1, sender: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } }, name: 'client_dedupe' }
);

module.exports = mongoose.model('Message', messageSchema);
