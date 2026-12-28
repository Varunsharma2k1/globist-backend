/**
 * Socket.IO gateway for chat.
 *
 * Auth: the app passes its JWT as `auth.token` in the handshake; it's
 * verified once per connection. Each socket joins `user:<id>` so all of a
 * user's devices get events.
 *
 * Client -> server (all take an ack callback `(res) => {}`):
 *   message:send      { conversationId, text, clientId, replyTo? } -> { ok, message } | { ok:false, error }
 *   conversation:read { conversationId }
 *   typing            { conversationId, isTyping }
 * Server -> client:
 *   message:new       { message, conversation }
 *   conversation:read { conversationId, userId, at }
 *   message:reaction  { conversationId, messageId, reactions }
 *   typing            { conversationId, userId, isTyping }
 *   presence          { userId, online }  (only to people you have a 1:1 chat with)
 *   plan:updated      { planId, reason } (after plan:subscribe { planId })
 */
const { Server } = require('socket.io');
const { userFromToken } = require('../../shared/middleware/auth');
const chat = require('./chat.service');
const { newBullConnection, enabled: redisEnabled } = require('../../infra/redis');

const presence = require('../../shared/presence');

const TYPING_EVERY_MS = 3000;

function attachSocket(httpServer, { origins }) {
  const io = new Server(httpServer, {
    path: '/socket.io',
    cors: { origin: origins, credentials: true },
  });
  chat.setIO(io);

  // Multi-instance fan-out (HLD: 2→N tasks behind the ALB).
  if (redisEnabled()) {
    const { createAdapter } = require('@socket.io/redis-adapter');
    io.adapter(createAdapter(newBullConnection(), newBullConnection()));
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('unauthorized'));
      const { user, sid } = await userFromToken(token);
      socket.data.userId = String(user._id);
      socket.data.sid = sid;
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  /**
   * Tell the people `userId` chats with 1:1 that they came online / went
   * offline. Not everyone: strangers shouldn't see your status, and a
   * broadcast to every socket gets expensive as the app grows.
   */
  async function sharePresence(userId, online) {
    const contacts = await chat.directContactIds(userId);
    if (contacts.length) io.to(contacts.map((id) => `user:${id}`)).emit('presence', { userId, online });
  }
  const logError = (err) => console.error('[socket presence]', err);

  io.on('connection', (socket) => {
    const userId = socket.data.userId;
    const typingAt = new Map(); // conversationId -> last "typing" fan-out (throttle)
    socket.join(`user:${userId}`);
    socket.join(`session:${socket.data.sid}`); // kicked when that session is revoked
    presence
      .connected(userId)
      .then((cameOnline) => cameOnline && sharePresence(userId, true))
      .catch(logError);

    const handler = (fn) => async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        reply({ ok: true, ...(await fn(payload || {})) });
      } catch (err) {
        reply({ ok: false, error: err.status ? err.message : 'Something went wrong' });
        if (!err.status) console.error('[socket]', err);
      }
    };

    socket.on(
      'message:send',
      handler(async ({ conversationId, text, clientId, reelId, tripId, stayId, image, replyTo }) => {
        await chat.checkSendRate(userId);
        const { message } = await chat.sendMessage(conversationId, userId, {
          text,
          clientId,
          reelId,
          tripId,
          stayId,
          image,
          replyTo,
        });
        return { message };
      })
    );

    socket.on(
      'conversation:read',
      handler(async ({ conversationId }) => chat.markRead(conversationId, userId))
    );

    socket.on(
      'typing',
      handler(async ({ conversationId, isTyping }) => {
        // "Started typing" at most every 3 s per thread (apps expire it after 5 s); "stopped" always goes.
        const key = String(conversationId || '');
        const now = Date.now();
        if (isTyping && now - (typingAt.get(key) || 0) < TYPING_EVERY_MS) return {};
        if (isTyping) typingAt.set(key, now);
        else typingAt.delete(key);
        if (typingAt.size > 50) typingAt.clear(); // a socket never needs more than a few
        const conv = await chat.getConversationFor(conversationId, userId);
        const me = conv.participants.find((p) => String(p._id) === userId);
        const name = (me?.name || '').split(' ')[0];
        for (const p of conv.participants) {
          if (String(p._id) !== userId) {
            chat.emitToUser(p._id, 'typing', { conversationId, userId, name, isTyping: !!isTyping });
          }
        }
        return {};
      })
    );

    // Group plans: join the plan's room only after a membership check.
    socket.on(
      'plan:subscribe',
      handler(async ({ planId }) => {
        const { planFor } = require('../plans/plans.access'); // lazy: plans depends on chat
        await planFor(String(planId || ''), userId, { lean: true });
        socket.join(`plan:${planId}`);
        return {};
      })
    );
    socket.on(
      'plan:unsubscribe',
      handler(async ({ planId }) => {
        socket.leave(`plan:${String(planId || '')}`);
        return {};
      })
    );

    // "Which of these people are online?" Answered only for your 1:1
    // contacts; anyone else is simply left out (reads as offline).
    socket.on(
      'presence:query',
      handler(async ({ userIds = [] }) => {
        const asked = (Array.isArray(userIds) ? userIds.slice(0, 200) : []).map(String);
        if (!asked.length) return { online: [] };
        const contacts = new Set(await chat.directContactIds(userId));
        return { online: await presence.whoIsOnline(asked.filter((id) => contacts.has(id))) };
      })
    );

    socket.on('disconnect', () => {
      presence
        .disconnected(userId)
        .then((wentOffline) => wentOffline && sharePresence(userId, false))
        .catch(logError);
    });
  });

  return io;
}

module.exports = { attachSocket };
