const express = require('express');
const router = express.Router();
const { auth } = require('../../shared/middleware/auth');
const chat = require('./chat.service');
const share = require('./share.service');
const rateLimit = require('../../shared/middleware/rateLimit');

const limitShare = rateLimit({ name: 'item-share', max: 20 });
// Reactions: quick taps are fine, a script hammering them is not.
const limitReact = rateLimit({ name: 'chat-react', max: 120, key: (req) => String(req.user._id) });

router.use(auth);

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    next(err);
  }
};

// GET /api/chat/conversations?cursor=&limit=30 → { conversations, nextCursor }
// Without `limit` (older app builds): the first 100, as before.
router.get(
  '/conversations',
  wrap(async (req, res) => {
    const { cursor, limit } = req.query;
    if (!cursor && !limit) {
      res.json({ conversations: await chat.listConversations(req.user._id), nextCursor: null });
      return;
    }
    res.json(await chat.listConversationsPage(req.user._id, { cursor, limit }));
  })
);

// GET /api/chat/unread
router.get(
  '/unread',
  wrap(async (req, res) => {
    res.json({ unread: await chat.unreadTotal(req.user._id) });
  })
);

// GET /api/chat/share-targets?q=  → who to show in the "send tape to" sheet
router.get(
  '/share-targets',
  wrap(async (req, res) => {
    res.json(await share.shareTargets(req.user._id, req.query));
  })
);

// POST /api/chat/conversations  { userId } | { agencyId }
router.post(
  '/conversations',
  wrap(async (req, res) => {
    const { userId, agencyId } = req.body || {};
    res.json({ conversation: await chat.findOrCreateConversation(req.user._id, { userId, agencyId }) });
  })
);

// GET /api/chat/conversations/:id/messages?before=<cursor>&limit=30 → { messages, hasMore, nextCursor }
router.get(
  '/conversations/:id/messages',
  wrap(async (req, res) => {
    res.json(await chat.listMessages(req.params.id, req.user._id, req.query));
  })
);

// POST /api/chat/conversations/:id/messages  { text, clientId }
// REST fallback for sending (also the only path on serverless hosts).
router.post(
  '/conversations/:id/messages',
  wrap(async (req, res) => {
    await chat.checkSendRate(req.user._id);
    const { message } = await chat.sendMessage(req.params.id, req.user._id, req.body);
    res.status(201).json({ message });
  })
);

// POST /api/chat/share  { kind: 'trip'|'stay', id, userIds?, conversationIds?, text?, clientId? }
// Sends a trip or a stay into chats (the "send to" sheet), like tapes.
// → 200 { sent: [{ conversationId, message }], failed: [{ ..., reason }] }
router.post(
  '/share',
  limitShare,
  wrap(async (req, res) => {
    const { kind, id, ...body } = req.body || {};
    res.json(await share.shareItem(req.user._id, { kind, id }, body));
  })
);

// DELETE /api/chat/conversations/:id/messages/:messageId?for=everyone|me
// everyone = only your own message, wiped for all; me = hidden just for you.
router.delete(
  '/conversations/:id/messages/:messageId',
  wrap(async (req, res) => {
    const forEveryone = req.query.for === 'everyone';
    res.json(await chat.deleteMessage(req.params.id, req.user._id, req.params.messageId, { forEveryone }));
  })
);

// PATCH /api/chat/conversations/:id/messages/:messageId  { text }
// Your own text message, within 15 minutes. Everyone gets message:edited.
router.patch(
  '/conversations/:id/messages/:messageId',
  limitReact,
  wrap(async (req, res) => {
    res.json(await chat.editMessage(req.params.id, req.user._id, req.params.messageId, req.body?.text));
  })
);

// PUT /api/chat/conversations/:id/messages/:messageId/reaction  { emoji } (null = remove)
// → { messageId, reactions: [{ user, emoji }] }; everyone in the chat gets message:reaction.
router.put(
  '/conversations/:id/messages/:messageId/reaction',
  limitReact,
  wrap(async (req, res) => {
    const emoji = req.body?.emoji ?? null;
    res.json(await chat.reactToMessage(req.params.id, req.user._id, req.params.messageId, emoji));
  })
);

// POST /api/chat/conversations/:id/read
router.post(
  '/conversations/:id/read',
  wrap(async (req, res) => {
    res.json(await chat.markRead(req.params.id, req.user._id));
  })
);

module.exports = router;
