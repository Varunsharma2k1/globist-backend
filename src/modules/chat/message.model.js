const mongoose = require('mongoose');

/**
 * One chat message. Two kinds:
 *   'text' → a normal message; `text` is required (checked in chat.service).
 *   'reel' → a tape someone shared into the chat; `reel` points at it and
 *            `text` is an optional note ("we HAVE to go here").
 *
 * We store only the reel's id, never a copy of it: if the creator deletes the
 * tape later, the chat shows "Tape unavailable" instead of a stale copy.
 */
const messageSchema = new mongoose.Schema(
  {
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
    sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    kind: { type: String, enum: ['text', 'reel'], default: 'text' },
    text: { type: String, default: '', trim: true, maxlength: 4000 },
    reel: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' },
    // Client-generated id: lets the app match its optimistic bubble to the
    // saved message, and makes retries idempotent (no duplicate on resend).
    clientId: { type: String },
  },
  { timestamps: true }
);

messageSchema.index({ conversation: 1, createdAt: -1 });
messageSchema.index({ conversation: 1, sender: 1, clientId: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('Message', messageSchema);
