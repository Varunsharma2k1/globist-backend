/**
 * Sharing a tape (reel) with people inside the app: the "send to" sheet.
 *
 *   shareTargets(me, { q })  → who to show in the sheet's grid
 *   shareReel(me, reelId, …) → send the tape to the people/chats picked
 *   shareItem(me, { kind, id }, …) → same for a trip or a stay
 *
 * A share is just a chat message of kind 'reel' (see message.model.js), so
 * it reuses everything chat already does: the inbox row, unread counts,
 * the live socket event and the push notification.
 *
 * Who can you send to? (keeps the feature from being used for spam)
 *   - any chat you're already in (1:1 or a group plan), or
 *   - someone you follow, or someone who follows you.
 * Strangers can't be messaged through a share.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const Conversation = require('./conversation.model');
const Follow = require('../users/follow.model');
const User = require('../users/user.model');
const Reel = require('../reels/reel.model');
const chat = require('./chat.service');
const { loadTripCards, loadStayCards } = require('./sharedCards');

// What can be shared besides tapes: the message field and its card loader.
const ITEMS = {
  trip: { field: 'tripId', load: loadTripCards, missing: 'Trip not found' },
  stay: { field: 'stayId', load: loadStayCards, missing: 'Stay not found' },
};

const MAX_RECIPIENTS = 15; // per share, same as Instagram
const MAX_TARGETS = 60; // people shown in the sheet at once
const PERSON_FIELDS = 'name avatar role';

const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);
/** Keeps only valid ids, removes repeats. */
const cleanIds = (list) => (Array.isArray(list) ? [...new Set(list.filter(isId))] : []);

// ── The grid ────────────────────────────────────────────────────────────────

/** Makes typed text safe to use inside a RegExp ("a.b" matches a dot, not any letter). */
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Searching: people I follow (side 'following') or who follow me (side
 * 'follower') whose name or username contains `search`, newest first.
 *
 * Done by the database over ALL of them, so it scales: someone with 5,000
 * follows still finds the one they followed two years ago. (The list
 * without a search only looks at the latest 200, which is plenty to show.)
 * Uses the follow indexes to find my rows, then joins each to its user.
 */
async function searchFollows(meId, side, search, limit) {
  const meField = side === 'following' ? 'follower' : 'following'; // the column that is me
  const re = new RegExp(escapeRegex(search), 'i');
  const rows = await Follow.aggregate([
    { $match: { [meField]: new mongoose.Types.ObjectId(String(meId)) } },
    { $sort: { createdAt: -1 } },
    { $lookup: { from: User.collection.name, localField: side, foreignField: '_id', as: 'person' } },
    { $unwind: '$person' }, // drops rows whose user was deleted
    { $match: { $or: [{ 'person.name': re }, { 'person.username': re }] } },
    { $limit: limit },
    // Only what the grid needs (never the password hash etc.).
    { $project: { _id: 0, person: { _id: 1, name: 1, avatar: 1, role: 1 } } },
  ]);
  return rows.map((r) => r.person);
}

/**
 * Who to show in the share sheet, best first:
 *   1. your recent chats (people and group plans), newest first
 *   2. people you follow
 *   3. people who follow you
 * Each person appears once. `q` filters by name (the sheet's search bar).
 *
 * Every item has the same shape, so the app can draw them all alike:
 *   { key, conversationId, userId, name, avatar, isGroup }
 * Send back `conversationId` when it's set, otherwise `userId`.
 */
async function shareTargets(meId, { q } = {}) {
  const me = String(meId);
  const search = typeof q === 'string' ? q.trim().toLowerCase().slice(0, 50) : '';

  // Three lists, fetched in parallel. Searching: the database filters the
  // follows (see searchFollows); otherwise the latest 200 of each.
  const [conversations, following, followers] = await Promise.all([
    chat.listConversations(meId),
    search
      ? searchFollows(meId, 'following', search, MAX_TARGETS)
      : Follow.find({ follower: meId })
          .sort({ createdAt: -1 })
          .limit(200)
          .populate('following', PERSON_FIELDS)
          .lean()
          .then((rows) => rows.map((r) => r.following)),
    search
      ? searchFollows(meId, 'follower', search, MAX_TARGETS)
      : Follow.find({ following: meId })
          .sort({ createdAt: -1 })
          .limit(200)
          .populate('follower', PERSON_FIELDS)
          .lean()
          .then((rows) => rows.map((r) => r.follower)),
  ]);

  const targets = [];
  const seenUsers = new Set([me]); // never suggest yourself

  for (const c of conversations) {
    // Searching: only chats whose name matches. (Their people still count
    // as "seen", so they're not listed twice below.)
    if (search && !(c.other.name || '').toLowerCase().includes(search)) {
      if (c.kind !== 'group') seenUsers.add(String(c.other._id));
      continue;
    }
    const isGroup = c.kind === 'group';
    const otherId = isGroup ? null : String(c.other._id);
    if (otherId) seenUsers.add(otherId);
    targets.push({
      key: `c:${c._id}`,
      conversationId: String(c._id),
      userId: otherId,
      name: c.other.name || '',
      avatar: c.other.avatar || '',
      isGroup,
    });
  }

  const people = [...following, ...followers];
  for (const person of people) {
    if (!person || seenUsers.has(String(person._id))) continue; // deleted user, or already listed
    seenUsers.add(String(person._id));
    targets.push({
      key: `u:${person._id}`,
      conversationId: null,
      userId: String(person._id),
      name: person.name || '',
      avatar: person.avatar || '',
      isGroup: false,
    });
  }

  return { targets: targets.slice(0, MAX_TARGETS) };
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** May `me` start a 1:1 chat with `userId` through a share? (see top of file) */
async function canShareWith(meId, userId) {
  const [connected, alreadyChatting] = await Promise.all([
    Follow.exists({
      $or: [
        { follower: meId, following: userId },
        { follower: userId, following: meId },
      ],
    }),
    Conversation.exists({ pairKey: Conversation.pairKeyFor(meId, userId) }),
  ]);
  return Boolean(connected || alreadyChatting);
}

/**
 * Posts one shared item (`what` = { reelId } | { tripId } | { stayId }) into
 * every picked chat, and into a 1:1 chat with every picked person.
 * One bad recipient doesn't stop the rest: it lands in `failed`.
 * @returns {{ sent: Array, failed: Array }}
 */
async function sendToAll(meId, what, { userIds, conversationIds, text, clientId } = {}) {
  const users = cleanIds(userIds);
  const convs = cleanIds(conversationIds);
  const total = users.length + convs.length;
  if (total === 0) throw new HttpError(400, 'Pick at least one person to send to');
  if (total > MAX_RECIPIENTS) throw new HttpError(400, `You can send to at most ${MAX_RECIPIENTS} at once`);

  const sent = [];
  const failed = [];
  const doneConversations = new Set(); // a user picked twice (as a person and a chat) gets it once

  // Step 1: turn every picked person into a 1:1 conversation id.
  const conversationIdsToSend = [...convs];
  for (const userId of users) {
    if (userId === String(meId)) {
      failed.push({ userId, reason: "You can't send to yourself" });
    } else if (!(await canShareWith(meId, userId))) {
      failed.push({ userId, reason: 'You can only send to people you follow or who follow you' });
    } else {
      try {
        const conv = await chat.findOrCreateConversation(meId, { userId });
        conversationIdsToSend.push(String(conv._id));
      } catch (err) {
        failed.push({ userId, reason: err.status ? err.message : 'Could not send' });
      }
    }
  }

  // Step 2: post it into each conversation (chat.sendMessage checks that
  // `me` is a member, and handles inbox, socket and push).
  const baseClientId = typeof clientId === 'string' && clientId ? clientId.slice(0, 32) : null;
  for (const conversationId of conversationIdsToSend) {
    if (doneConversations.has(conversationId)) continue;
    doneConversations.add(conversationId);
    try {
      const { message, duplicate } = await chat.sendMessage(conversationId, meId, {
        ...what,
        text,
        // One clientId per chat, derived from the share's, so a retry matches each message.
        clientId: baseClientId ? `${baseClientId}:${conversationId}` : undefined,
      });
      sent.push({ conversationId, message, duplicate });
    } catch (err) {
      failed.push({ conversationId, reason: err.status ? err.message : 'Could not send' });
    }
  }
  return { sent, failed };
}

/**
 * Sends a trip or a stay to several people/chats at once ("send to" sheet).
 * @param item  { kind: 'trip'|'stay', id }
 * @param body  same as shareReel: { userIds?, conversationIds?, text?, clientId? }
 * @returns { sent: [{ conversationId, message }], failed: [{ ..., reason }] }
 */
async function shareItem(meId, { kind, id } = {}, body = {}) {
  const item = ITEMS[kind];
  if (!item) throw new HttpError(400, 'You can share a trip or a stay');
  // Checked once up front: a draft, paused or hidden listing fails with one clear error.
  const card = isId(id) ? (await item.load([id])).get(String(id)) : null;
  if (!card) throw new HttpError(404, item.missing);
  const { sent, failed } = await sendToAll(meId, { [item.field]: id }, body);
  return { sent: sent.map(({ conversationId, message }) => ({ conversationId, message })), failed };
}

/**
 * Sends one tape to several people/chats at once.
 *
 * @param meId     the sender
 * @param reelId   the tape being shared
 * @param body     { userIds?: [], conversationIds?: [], text?: string, clientId?: string }
 *                 text     = optional note sent with the tape
 *                 clientId = makes a retry safe: resending the same share
 *                            doesn't post the tape twice in any chat
 * @returns { sent: [{ conversationId, message }], failed: [{ userId|conversationId, reason }], shares }
 *
 * One bad recipient doesn't stop the rest: it lands in `failed` with a reason.
 */
async function shareReel(meId, reelId, body = {}) {
  // Check the tape once up front, so a deleted tape fails fast with one clear error.
  const playable = isId(reelId)
    ? await Reel.exists({ _id: reelId, status: { $in: ['ready', null] }, mediaUrl: { $nin: [null, ''] } })
    : null;
  if (!playable) throw new HttpError(404, 'Tape not found');

  const { sent, failed } = await sendToAll(meId, { reelId }, body);

  // Step 3: count the share on the tape (feeds ranking later). Retries
  // (duplicates) don't count again. Shares are rare next to likes/views,
  // so a plain $inc is fine here; no Redis counter needed.
  const newShares = sent.filter((s) => !s.duplicate).length;
  let shares;
  if (newShares > 0) {
    const reel = await Reel.findByIdAndUpdate(reelId, { $inc: { shares: newShares } }, { new: true })
      .select('shares')
      .lean();
    shares = reel?.shares;
  } else {
    shares = (await Reel.findById(reelId).select('shares').lean())?.shares;
  }

  return {
    sent: sent.map(({ conversationId, message }) => ({ conversationId, message })),
    failed,
    shares: shares || 0,
  };
}

module.exports = { shareTargets, shareReel, shareItem, MAX_RECIPIENTS };
