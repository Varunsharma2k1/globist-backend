/**
 * Chat domain logic shared by the REST routes and the Socket.IO gateway, so a
 * message sent either way is stored and fanned out identically.
 *
 * Realtime fan-out goes to per-user rooms (`user:<id>`), so every device a
 * user has open receives events. With a single server process the in-memory
 * adapter is enough; when running several instances, plug in
 * @socket.io/redis-adapter (the HLD's Redis) and nothing else changes.
 */
const mongoose = require('mongoose');
const Conversation = require('./conversation.model');
const Message = require('./message.model');
const User = require('../users/user.model');
const Agency = require('../trips/agency.model');
const Reel = require('../reels/reel.model');
const notifications = require('../notifications/notifications.service');
const { loadTripCards, loadStayCards } = require('./sharedCards');
const storage = require('../../infra/storage');
const logger = require('../../infra/logger');

// Chat photos: `chat/<senderId>/<random>.<ext>` in the private bucket.
const CHAT_PHOTO = /^chat\/([a-f0-9]{24})\/[a-f0-9]{24}\.(jpg|png|webp)$/;
const PHOTO_LINK_TTL_SEC = 24 * 3600; // the app refreshes links when it reloads the chat
const dimension = (v) => (Number.isInteger(v) && v > 0 && v <= 20000 ? v : undefined);

/** The photo as the app sees it: a signed link and its size; the key stays on the server. */
async function photoView(image) {
  if (!image?.key) return null;
  const url = await storage.signedGetUrl({ key: image.key, bucket: 'raw', expiresIn: PHOTO_LINK_TTL_SEC });
  return { url, width: image.width || null, height: image.height || null };
}
const { cache } = require('../../infra/redis');
const env = require('../../config/env');

let io = null;
const setIO = (instance) => {
  io = instance;
};
/** Drops live sockets of a revoked session (works across instances via the Redis adapter). */
const disconnectSession = (sid) => {
  io?.in(`session:${sid}`).disconnectSockets(true);
};
const emitToUser = (userId, event, payload) => {
  if (io) io.to(`user:${userId}`).emit(event, payload);
};

const { parseCursor, olderThan, pageSize, page } = require('../../shared/cursor');
const httpError = (status, message) => Object.assign(new Error(message), { status });
const isId = (v) => mongoose.isValidObjectId(v);

const USER_FIELDS = 'name avatar role explorerTier isVerified';

// ── Shared tapes (reels) inside chat ────────────────────────────────────────
// Only what the chat bubble needs to draw a preview card, nothing private.
const REEL_CARD_FIELDS = 'caption location thumbnailUrl mediaUrl hlsUrl imageType status user';

/**
 * Turns a reel document into the small card the chat bubble shows.
 * Returns null when the tape can't be played any more (deleted, failed
 * transcode): the app then shows "Tape unavailable".
 */
function reelCard(reel) {
  if (!reel) return null;
  const playable = ['ready', null, undefined].includes(reel.status) && Boolean(reel.mediaUrl);
  if (!playable) return null;
  return {
    _id: reel._id,
    caption: reel.caption || '',
    location: reel.location || '',
    thumbnailUrl: reel.thumbnailUrl || '',
    // The video itself, so the app can start downloading it while the card
    // is on screen (before the tap), like Instagram. Same URL the feed sends.
    mediaUrl: reel.mediaUrl,
    imageType: reel.imageType || '',
    creator: reel.user ? { _id: reel.user._id, name: reel.user.name, avatar: reel.user.avatar || '' } : null,
  };
}

/** Loads the cards for many reel ids at once (one query) → Map(id → card). */
async function loadReelCards(reelIds) {
  if (!reelIds.length) return new Map();
  const reels = await Reel.find({ _id: { $in: reelIds } })
    .select(REEL_CARD_FIELDS)
    .populate('user', 'name avatar')
    .lean();
  return new Map(reels.map((r) => [String(r._id), reelCard(r)]));
}

/**
 * Replaces each shared item's id with its card (null once it's gone):
 * `reel`, `trip` or `stay`, per the message's kind. One query per kind.
 * Text messages pass through untouched.
 */
async function attachReelCards(messages) {
  const idsOf = (kind) => messages.filter((m) => m.kind === kind && m[kind]).map((m) => m[kind]);
  const [reels, trips, stays] = await Promise.all([
    loadReelCards(idsOf('reel')),
    loadTripCards(idsOf('trip')),
    loadStayCards(idsOf('stay')),
  ]);
  const cards = { reel: reels, trip: trips, stay: stays };
  return Promise.all(
    messages.map(async ({ hiddenFor: _hidden, ...m }) => {
      if (m.deletedAt) return { ...m, deleted: true };
      if (m.kind === 'image') return { ...m, image: await photoView(m.image) };
      return cards[m.kind] ? { ...m, [m.kind]: cards[m.kind].get(String(m[m.kind])) || null } : m;
    })
  );
}

/** What the inbox row and push notification say for a message. */
const SHARED_LABEL = { reel: 'Shared a tape', trip: 'Shared a trip', stay: 'Shared a stay', image: '📷 Photo' };
const previewText = (kind, text) => text || SHARED_LABEL[kind] || '';

const BUSINESS_FIELDS = 'name isVerified owner kinds';

/**
 * The business a person speaks for in this chat. First the chat's own
 * business, but only if they own it: a chat opened from a business's page is
 * tagged with it, and its owner must see the CUSTOMER, not themselves. Then
 * the business they own, if any: when two partners talk, each sees the other
 * as a business (name, tick, page), not as a traveller.
 * `owned` maps userId → the business that user owns (see ownedBusinesses).
 */
function businessOf(conv, person, owned) {
  if (!person?._id) return null;
  const agency = conv.agency && conv.agency.name ? conv.agency : null;
  if (agency && String(agency.owner || '') === String(person._id)) return agency;
  return owned?.get(String(person._id)) || null;
}

/**
 * The businesses owned by the people in these direct chats, in ONE query
 * (uses the unique owner index). Only agency-role accounts can own one, and
 * only APPROVED businesses count: an unapproved page is hidden from others
 * (it would 404) and must not borrow a business's look before review.
 * @returns {Promise<Map<string, object>>} userId → { _id, name, isVerified, kinds }
 */
async function ownedBusinesses(convs) {
  const ids = new Set();
  for (const conv of convs) {
    if (!conv || conv.kind === 'group') continue;
    for (const p of conv.participants || []) if (p?.role === 'agency' && p._id) ids.add(String(p._id));
  }
  if (!ids.size) return new Map();
  const rows = await Agency.find({ owner: { $in: [...ids] }, isVerified: true })
    .select(BUSINESS_FIELDS)
    .lean();
  return new Map(rows.map((a) => [String(a.owner), a]));
}

/** Shapes a conversation for one viewer: the other person, their unread count. */
function serializeConversation(conv, viewerId, owned) {
  const me = String(viewerId);
  if (conv.kind === 'group') {
    return {
      _id: conv._id,
      kind: 'group',
      plan: conv.plan,
      other: { _id: null, name: conv.title || 'Group plan', avatar: '', role: 'group', isVerified: false },
      members: conv.participants.length,
      agency: null,
      lastMessage: conv.lastMessage?.createdAt ? conv.lastMessage : null,
      unread: conv.unread?.get(me) || 0,
      otherLastReadAt: null,
      // When each other member last read the chat: "Seen by" and blue ticks.
      readAt: Object.fromEntries([...(conv.lastReadAt?.entries?.() || [])].filter(([id]) => id !== me)),
      updatedAt: conv.updatedAt,
    };
  }
  const other = conv.participants.find((p) => String(p._id || p) !== me) || {};
  // The business name stands in for the other person only when they own it.
  const agency = businessOf(conv, other, owned);
  return {
    _id: conv._id,
    other: {
      _id: other._id,
      name: agency ? agency.name : other.name,
      avatar: other.avatar || '',
      role: agency ? 'agency' : other.role,
      // Blue tick = an approved agency only. A user's isVerified just means
      // their email is confirmed; showing it as a badge would let anyone look official.
      isVerified: agency ? Boolean(agency.isVerified) : false,
    },
    agency: agency
      ? { _id: agency._id, name: agency.name, isVerified: Boolean(agency.isVerified), kinds: agency.kinds || ['trips'] }
      : null,
    lastMessage: conv.lastMessage?.createdAt ? conv.lastMessage : null,
    unread: conv.unread?.get(me) || 0,
    otherLastReadAt: conv.lastReadAt?.get(String(other._id)) || null,
    updatedAt: conv.updatedAt,
  };
}

async function loadConversation(id) {
  return Conversation.findById(id).populate('participants', USER_FIELDS).populate('agency', BUSINESS_FIELDS);
}

/** Throws unless `userId` is in the conversation. */
async function getConversationFor(conversationId, userId) {
  if (!isId(conversationId)) throw httpError(404, 'Conversation not found');
  const conv = await loadConversation(conversationId);
  if (!conv || !conv.participants.some((p) => String(p._id) === String(userId))) {
    throw httpError(404, 'Conversation not found');
  }
  return conv;
}

/**
 * Your chats, most recent activity first (a new message bumps `updatedAt`).
 * Called with no options (share sheet, old app builds): the first 100, as
 * a plain array. The inbox pages through them instead:
 * listConversationsPage(me, { cursor, limit }) → { conversations, nextCursor }.
 */
async function listConversations(userId) {
  return (await listConversationsPage(userId, { limit: 100 })).conversations;
}

/**
 * One page of the inbox. Next page: pass the returned `nextCursor`.
 * (A chat that gets a new message while you scroll jumps to the top: it
 * won't show up twice, you'll see it there on the next refresh.)
 */
async function listConversationsPage(userId, { cursor, limit } = {}) {
  const size = pageSize(limit, 30, 100);
  const query = Conversation.find({ participants: userId, ...olderThan(parseCursor(cursor), 'updatedAt') })
    .sort({ updatedAt: -1, _id: -1 }) // uses the { participants, updatedAt } index
    .populate('participants', USER_FIELDS)
    .populate('agency', BUSINESS_FIELDS);
  const { rows, nextCursor } = await page(query, size, 'updatedAt');
  const owned = await ownedBusinesses(rows);
  return { conversations: rows.map((c) => serializeConversation(c, userId, owned)), nextCursor };
}

/**
 * Resolves who `me` wants to talk to. An agency is reached through its owner
 * account; seeded agencies have no owner yet, so one is created on first
 * contact (an agency-role user that can later be claimed/logged into).
 */
async function resolveRecipient({ userId, agencyId }) {
  if (agencyId) {
    if (!isId(agencyId)) throw httpError(404, 'Agency not found');
    const agency = await Agency.findById(agencyId);
    if (!agency) throw httpError(404, 'Agency not found');
    if (agency.owner && (await User.exists({ _id: agency.owner }))) {
      return { recipientId: agency.owner, agencyId: agency._id };
    }
    // No owner yet. Two people may message this agency at the same moment,
    // so claim it atomically: we only set the owner if it's still the one we
    // saw (missing, or a deleted account). Whoever loses deletes their spare
    // account and uses the winner's.
    const owner = await User.create({
      name: agency.name,
      role: 'agency',
      password: new mongoose.Types.ObjectId().toString(),
      isVerified: agency.isVerified,
    });
    const claimed = await Agency.findOneAndUpdate(
      { _id: agency._id, owner: agency.owner || null }, // null also matches "field missing"
      { $set: { owner: owner._id } },
      { new: true }
    );
    if (claimed) return { recipientId: owner._id, agencyId: agency._id };
    await User.deleteOne({ _id: owner._id });
    const winner = await Agency.findById(agency._id).select('owner').lean();
    return { recipientId: winner.owner, agencyId: agency._id };
  }
  if (!isId(userId) || !(await User.exists({ _id: userId }))) {
    throw httpError(404, 'User not found');
  }
  return { recipientId: userId, agencyId: null };
}

/**
 * Stops one user flooding chats. Called by the two "send one message" paths
 * (socket and REST); not by tape sharing, which has its own recipient cap.
 * Fixed window: at most RATE_LIMIT_CHAT_MAX messages per RATE_LIMIT_CHAT_WINDOW_SEC.
 */
async function checkSendRate(userId) {
  const { chatMax, chatWindowSec } = env.rateLimit;
  const window = Math.floor(Date.now() / 1000 / chatWindowSec);
  let count;
  try {
    count = await cache.incr(`rl:chat-send:${userId}:${window}`, 1, chatWindowSec + 1);
  } catch {
    return; // the counter's store is down: let the message through rather than block chat
  }
  if (count > chatMax) throw httpError(429, "You're sending messages too fast. Wait a few seconds.");
}

/**
 * Everyone `userId` has a 1:1 chat with (not group chats). Presence
 * ("online") is shared only with these people.
 */
async function directContactIds(userId) {
  const ids = await Conversation.distinct('participants', {
    participants: userId,
    kind: { $ne: 'group' }, // older chats have no `kind`: $ne matches them too
  });
  return ids.map(String).filter((id) => id !== String(userId));
}

async function findOrCreateConversation(meId, target) {
  const { recipientId, agencyId } = await resolveRecipient(target);
  if (String(recipientId) === String(meId)) throw httpError(400, "You can't message yourself");

  const pairKey = Conversation.pairKeyFor(meId, recipientId);
  // Upsert keeps this race-safe if both users open the thread at once.
  const conv = await Conversation.findOneAndUpdate(
    { pairKey },
    {
      $setOnInsert: { participants: [meId, recipientId], pairKey },
      ...(agencyId ? { $set: { agency: agencyId } } : {}),
    },
    { upsert: true, new: true }
  );
  const full = await loadConversation(conv._id);
  return serializeConversation(full, meId, await ownedBusinesses([full]));
}

/**
 * One page of a chat, going back in time. First page: the latest messages.
 * Next page: `before` = the returned `nextCursor` ("<createdAt>_<id>"; a bare
 * date from older app builds still works). Messages come oldest-first, ready
 * to draw; `hasMore` is kept for older app builds.
 */
async function listMessages(conversationId, userId, { before, limit } = {}) {
  await getConversationFor(conversationId, userId);
  const size = pageSize(limit, 30, 100);
  const query = Message.find({
    conversation: conversationId,
    hiddenFor: { $ne: userId }, // "Delete for me"
    ...olderThan(parseCursor(before)),
  })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const { rows, nextCursor } = await page(query, size);
  // Oldest first for rendering; shared tapes get their preview card.
  return { messages: await attachReelCards(rows.reverse()), hasMore: Boolean(nextCursor), nextCursor };
}

/**
 * Sends a message into a conversation the sender is part of.
 *   { text }                → a normal text message
 *   { reelId, text? }       → shares a tape; text is an optional note
 *   { tripId | stayId, text? } → shares a trip / a stay the same way
 * Returns { message, duplicate }; the shared item comes back as its card.
 */
async function sendMessage(conversationId, senderId, { text, clientId, reelId, tripId, stayId, image, replyTo } = {}) {
  const body = typeof text === 'string' ? text.trim() : '';
  if (body.length > 4000) throw httpError(400, 'Message is too long');

  // 1. Work out what kind of message this is, and check it's valid.
  const given = (v) => v !== undefined && v !== null;
  const shared = [
    ['reel', reelId, loadReelCards, 'Tape not found'],
    ['trip', tripId, loadTripCards, 'Trip not found'],
    ['stay', stayId, loadStayCards, 'Stay not found'],
  ].filter(([, id]) => given(id));
  const hasPhoto = given(image);
  if (shared.length + (hasPhoto ? 1 : 0) > 1) throw httpError(400, 'Share one thing at a time');
  let kind = 'text';
  let card = null;
  let itemId = null;
  if (hasPhoto) {
    // Only a photo THIS sender uploaded for chat, and only once it's really there.
    const key = typeof image?.key === 'string' ? image.key : '';
    const match = CHAT_PHOTO.exec(key);
    if (!match || match[1] !== String(senderId)) throw httpError(400, 'Add photos from the app');
    if (!(await storage.exists({ key, bucket: 'raw' }))) {
      throw httpError(400, 'The photo did not finish uploading. Try again.');
    }
    kind = 'image';
    itemId = { key, width: dimension(image.width), height: dimension(image.height) };
  } else if (shared.length) {
    const [what, id, load, missing] = shared[0];
    if (!isId(id)) throw httpError(404, missing);
    card = (await load([String(id)])).get(String(id));
    if (!card) throw httpError(404, missing); // missing, or not public any more
    kind = what;
    itemId = id;
  } else if (!body) {
    throw httpError(400, 'Message text is required');
  }

  const conv = await getConversationFor(conversationId, senderId);
  // Groups set to "only admins can send messages".
  if (conv.kind === 'group' && conv.plan) await assertCanSend(conv.plan, senderId);
  const cid = typeof clientId === 'string' && clientId ? clientId.slice(0, 64) : undefined;
  // Duplicates are returned as stored, with their tape card attached.
  const findDuplicate = async () => {
    const found = await Message.findOne({ conversation: conv._id, sender: senderId, clientId: cid }).lean();
    return found ? (await attachReelCards([found]))[0] : null;
  };

  // 2. Idempotent retry: same clientId from same sender returns the stored copy.
  if (cid) {
    const existing = await findDuplicate();
    if (existing) return { message: existing, duplicate: true };
  }

  // 3. A reply: quote the message it answers (same chat, not deleted). A
  //    quote that can't be found is dropped; the message still sends.
  const reply = await replySnapshot(conv._id, replyTo);

  // 4. Save it.
  let message;
  try {
    message = (
      await Message.create({
        conversation: conv._id,
        sender: senderId,
        kind,
        text: body,
        ...(kind !== 'text' ? { [kind]: itemId } : {}),
        ...(reply ? { reply } : {}),
        clientId: cid,
      })
    ).toObject();
  } catch (err) {
    if (err.code === 11000 && cid) return { message: await findDuplicate(), duplicate: true };
    throw err;
  }
  // The app gets the card (or the photo's signed link), not a bare id or key.
  if (kind === 'image') message.image = await photoView(message.image);
  else if (kind !== 'text') message[kind] = card;

  // 5. Update the inbox row, then tell everyone in the chat (socket + push).
  const preview = previewText(kind, body);

  const inc = {};
  for (const p of conv.participants) {
    if (String(p._id) !== String(senderId)) inc[`unread.${p._id}`] = 1;
  }
  const updated = await Conversation.findByIdAndUpdate(
    conv._id,
    {
      $set: {
        lastMessage: { text: preview, sender: senderId, createdAt: message.createdAt },
        [`lastReadAt.${senderId}`]: message.createdAt,
        [`unread.${senderId}`]: 0,
      },
      $inc: inc,
    },
    { new: true }
  )
    .populate('participants', USER_FIELDS)
    .populate('agency', BUSINESS_FIELDS);

  const owned = await ownedBusinesses([updated]);
  for (const p of updated.participants) {
    emitToUser(p._id, 'message:new', {
      message,
      conversation: serializeConversation(updated, p._id, owned),
    });
  }
  if (updated.kind === 'group' && updated.plan) {
    // My plans inbox: move the plan up, clear members' cached lists, nudge open apps.
    require('../plans/plans.activity').touchSafe(updated.plan, 'message', {
      memberIds: updated.participants.map((p) => p._id),
    });
  }
  const sender = updated.participants.find((p) => String(p._id) === String(senderId));
  for (const p of updated.participants) {
    if (String(p._id) === String(senderId)) continue;
    // Push for when the app is backgrounded; the app ignores it in the open thread.
    notifications
      .notify(p._id, {
        title:
          updated.kind === 'group'
            ? `${sender?.name || 'Someone'} · ${updated.title || 'Group plan'}`
            : businessOf(updated, sender, owned)?.name || sender?.name || 'New message',
        body: preview.length > 120 ? `${preview.slice(0, 117)}…` : preview,
        data: { type: 'chat', conversationId: String(conv._id) },
      })
      .catch(() => {});
  }
  return { message, duplicate: false };
}

const DELETED_TEXT = 'This message was deleted';

/**
 * Deletes a message.
 *   forEveryone: only its sender. The content is wiped for everyone (a
 *     photo's file is removed from storage too) and "This message was
 *     deleted" shows in its place, live on every phone.
 *   otherwise ("Delete for me"): any message in a chat you're in; hidden only
 *     for you (your other devices update live).
 * Safe to repeat. → { messageId, forEveryone }
 */
async function deleteMessage(conversationId, userId, messageId, { forEveryone = false } = {}) {
  const conv = await getConversationFor(conversationId, userId);
  if (!isId(messageId)) throw httpError(404, 'Message not found');
  const msg = await Message.findOne({ _id: messageId, conversation: conv._id }).lean();
  if (!msg) throw httpError(404, 'Message not found');
  const ids = { conversationId: String(conv._id), messageId: String(msg._id) };

  if (!forEveryone) {
    await Message.updateOne({ _id: msg._id }, { $addToSet: { hiddenFor: userId } });
    emitToUser(userId, 'message:deleted', { ...ids, forEveryone: false });
    return { messageId: ids.messageId, forEveryone: false };
  }

  if (msg.kind === 'system') throw httpError(400, 'Group notices can only be deleted for you');
  const own = String(msg.sender) === String(userId);
  const byAdmin = !own && conv.kind === 'group' && conv.plan && (await isGroupAdmin(conv.plan, userId));
  if (!own && !byAdmin) {
    throw httpError(403, 'You can only delete your own messages for everyone');
  }
  if (!msg.deletedAt) {
    await Message.updateOne(
      { _id: msg._id },
      {
        $set: { deletedAt: new Date(), kind: 'text', text: '', ...(byAdmin ? { deletedBy: userId } : {}) },
        $unset: { reel: 1, trip: 1, stay: 1, image: 1, reactions: 1, reply: 1 },
      }
    );
    // Replies quoting it lose the quote's words too: deleted means gone.
    await Message.updateMany(
      { conversation: conv._id, 'reply.message': msg._id },
      { $set: { 'reply.text': '', 'reply.deleted': true } }
    );
    // A deleted photo is gone for real, not just hidden.
    if (msg.image?.key) {
      storage
        .deleteKeys({ keys: [msg.image.key], bucket: 'raw' })
        .catch((err) => logger.warn('[chat] photo not removed', { err: err.message }));
    }
    // It was the latest message: the inbox row says so too.
    const wasLast =
      conv.lastMessage?.createdAt &&
      new Date(conv.lastMessage.createdAt).getTime() === new Date(msg.createdAt).getTime() &&
      String(conv.lastMessage.sender) === String(msg.sender);
    if (wasLast) {
      await Conversation.updateOne({ _id: conv._id }, { $set: { 'lastMessage.text': DELETED_TEXT } });
    }
    for (const p of conv.participants) {
      emitToUser(p._id, 'message:deleted', {
        ...ids,
        forEveryone: true,
        ...(byAdmin ? { deletedBy: String(userId) } : {}),
        ...(wasLast ? { lastMessageText: DELETED_TEXT } : {}),
      });
    }
  }
  return { messageId: ids.messageId, forEveryone: true };
}

// ── Group admin rules (the plan owns them; loaded lazily: plans requires chat) ──
const groupPlan = (planId) =>
  require('../plans/plan.models').Plan.findById(planId).select('owner members settings').lean();

async function isGroupAdmin(planId, userId) {
  const plan = await groupPlan(planId);
  return Boolean(plan) && require('../plans/plans.access').isAdmin(plan, userId);
}

/** Throws when the group is set to "only admins can send" and I'm not one. */
async function assertCanSend(planId, userId) {
  const plan = await groupPlan(planId);
  if (!plan || plan.settings?.sendMessages !== 'admins') return;
  if (!require('../plans/plans.access').isAdmin(plan, userId)) {
    throw httpError(403, 'Only admins can send messages');
  }
}

/**
 * A notice in a plan's group chat ("Riya made Aman an admin"): saved like a
 * message (kind 'system', sender = who did it), shown to everyone live. It
 * moves the chat up but adds no unread count and sends no push.
 */
async function postSystem(planId, actorId, text) {
  const conv = await Conversation.findOne({ pairKey: `plan:${planId}` });
  if (!conv) return null;
  const body = String(text).slice(0, 300);
  const message = (
    await Message.create({ conversation: conv._id, sender: actorId, kind: 'system', text: body })
  ).toObject();
  const updated = await Conversation.findByIdAndUpdate(
    conv._id,
    { $set: { lastMessage: { text: body, sender: actorId, createdAt: message.createdAt } } },
    { returnDocument: 'after' }
  ).populate('participants', USER_FIELDS);
  const owned = new Map();
  for (const p of updated.participants) {
    emitToUser(p._id, 'message:new', { message, conversation: serializeConversation(updated, p._id, owned) });
  }
  return message;
}

/** Same, never failing the action that triggered it. */
const postSystemSafe = (planId, actorId, text) =>
  postSystem(planId, actorId, text).catch((err) => logger.warn('[chat] notice not posted', { err: err.message }));

/** The quote a reply carries, or null when there's nothing (valid) to quote. */
async function replySnapshot(conversationId, replyTo) {
  if (!replyTo || !isId(replyTo)) return null;
  const quoted = await Message.findOne({
    _id: replyTo,
    conversation: conversationId,
    deletedAt: null,
    kind: { $ne: 'system' },
  })
    .select('sender kind text')
    .lean();
  if (!quoted) return null;
  return {
    message: quoted._id,
    sender: quoted.sender,
    kind: quoted.kind,
    text: previewText(quoted.kind, quoted.text).slice(0, 140),
  };
}

const EDIT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Changes the words of my own text message, within 15 minutes of sending
 * it (like other chat apps). Quotes of it follow; everyone sees "edited".
 * → { messageId, text, editedAt }
 */
async function editMessage(conversationId, userId, messageId, text) {
  const conv = await getConversationFor(conversationId, userId);
  const body = typeof text === 'string' ? text.trim() : '';
  if (!body) throw httpError(400, 'Message text is required');
  if (body.length > 4000) throw httpError(400, 'Message is too long');
  if (!isId(messageId)) throw httpError(404, 'Message not found');
  const msg = await Message.findOne({ _id: messageId, conversation: conv._id, deletedAt: null }).lean();
  if (!msg) throw httpError(404, 'Message not found');
  if (String(msg.sender) !== String(userId)) throw httpError(403, 'You can only edit your own messages');
  if (msg.kind !== 'text') throw httpError(400, 'Only text messages can be edited');
  if (Date.now() - new Date(msg.createdAt).getTime() > EDIT_WINDOW_MS) {
    throw httpError(400, 'Messages can be edited for 15 minutes after sending');
  }
  const editedAt = new Date();
  await Message.updateOne({ _id: msg._id }, { $set: { text: body, editedAt } });
  await Message.updateMany(
    { conversation: conv._id, 'reply.message': msg._id },
    { $set: { 'reply.text': body.slice(0, 140) } }
  );
  const wasLast =
    conv.lastMessage?.createdAt &&
    new Date(conv.lastMessage.createdAt).getTime() === new Date(msg.createdAt).getTime() &&
    String(conv.lastMessage.sender) === String(msg.sender);
  if (wasLast) await Conversation.updateOne({ _id: conv._id }, { $set: { 'lastMessage.text': body } });
  const payload = {
    conversationId: String(conv._id),
    messageId: String(msg._id),
    text: body,
    editedAt,
    ...(wasLast ? { lastMessageText: body } : {}),
  };
  for (const p of conv.participants) emitToUser(p._id || p, 'message:edited', payload);
  return { messageId: payload.messageId, text: body, editedAt };
}

/** The emoji people can react with. One per person per message. */
const REACTIONS = ['❤️', '😂', '😮', '😢', '🔥', '👍'];

/**
 * Sets (or with `emoji` null, removes) my reaction to a message, then tells
 * everyone in the chat. Not on a deleted message, or one hidden for me.
 * → { messageId, reactions: [{ user, emoji }] }
 */
async function reactToMessage(conversationId, userId, messageId, emoji) {
  const conv = await getConversationFor(conversationId, userId);
  if (emoji !== null && !REACTIONS.includes(emoji)) throw httpError(400, 'Pick one of the reactions');
  if (!isId(messageId)) throw httpError(404, 'Message not found');
  const filter = {
    _id: messageId,
    conversation: conv._id,
    deletedAt: null,
    kind: { $ne: 'system' },
    hiddenFor: { $ne: userId },
  };
  if (!(await Message.exists(filter))) throw httpError(404, 'Message not found');
  // Swap mine in one write: keep everyone else's, then add mine (if any).
  const me = new mongoose.Types.ObjectId(String(userId));
  const others = { $filter: { input: { $ifNull: ['$reactions', []] }, cond: { $ne: ['$$this.user', me] } } };
  const mine = emoji ? [{ user: me, emoji }] : [];
  const updated = await Message.findOneAndUpdate(filter, [{ $set: { reactions: { $concatArrays: [others, mine] } } }], {
    returnDocument: 'after',
    updatePipeline: true,
    projection: { reactions: 1 },
  }).lean();
  if (!updated) throw httpError(404, 'Message not found');
  const reactions = (updated.reactions || []).map((r) => ({ user: String(r.user), emoji: r.emoji }));
  const payload = { conversationId: String(conv._id), messageId: String(updated._id), reactions };
  for (const p of conv.participants) emitToUser(p._id || p, 'message:reaction', payload);
  return { messageId: payload.messageId, reactions };
}

async function markRead(conversationId, userId) {
  const conv = await getConversationFor(conversationId, userId);
  const at = new Date();
  await Conversation.updateOne({ _id: conv._id }, { $set: { [`unread.${userId}`]: 0, [`lastReadAt.${userId}`]: at } });
  for (const p of conv.participants) {
    emitToUser(p._id, 'conversation:read', { conversationId: String(conv._id), userId: String(userId), at });
  }
  if (conv.kind === 'group' && conv.plan) {
    // Only my unread changed: refresh my inbox, don't reorder anyone's.
    require('../plans/plans.activity').touchSafe(conv.plan, 'read', { memberIds: [userId], bump: false });
  }
  return { at };
}

async function unreadTotal(userId) {
  const convs = await Conversation.find({ participants: userId }, 'unread').lean();
  return convs.reduce((sum, c) => sum + (c.unread?.[String(userId)] || 0), 0);
}

/**
 * Group chat for a trip plan: created once (upsert on pairKey "plan:<id>"),
 * participants kept in step with the plan's members by the plans module.
 */
async function ensureGroupConversation(planId, title, memberIds) {
  const conv = await Conversation.findOneAndUpdate(
    { pairKey: `plan:${planId}` },
    {
      $setOnInsert: { pairKey: `plan:${planId}`, kind: 'group', plan: planId },
      $set: { title: String(title || '').slice(0, 80) },
      $addToSet: { participants: { $each: memberIds } },
    },
    { upsert: true, new: true }
  );
  return conv._id;
}

const setGroupMembers = (planId, { add, remove, title } = {}) =>
  Conversation.updateOne(
    { pairKey: `plan:${planId}` },
    {
      ...(add ? { $addToSet: { participants: add } } : {}),
      ...(remove ? { $pull: { participants: remove }, $unset: { [`unread.${remove}`]: 1 } } : {}),
      ...(title ? { $set: { title: String(title).slice(0, 80) } } : {}),
    }
  );

/** Socket helpers for the plans module (room = "plan:<id>"). */
const emitToRoom = (room, event, payload) => {
  if (io) io.to(room).emit(event, payload);
};
const leaveRoom = (userId, room) => {
  io?.in(`user:${userId}`).socketsLeave(room);
};

module.exports = {
  REACTIONS,
  reactToMessage,
  postSystem,
  postSystemSafe,
  editMessage,
  deleteMessage,
  ensureGroupConversation,
  setGroupMembers,
  emitToRoom,
  leaveRoom,
  setIO,
  disconnectSession,
  emitToUser,
  getConversationFor,
  checkSendRate,
  directContactIds,
  listConversations,
  listConversationsPage,
  findOrCreateConversation,
  listMessages,
  sendMessage,
  markRead,
  unreadTotal,
};
