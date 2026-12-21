// Chat over Socket.IO: who sees your "online" status, and the send rate limit.
// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.RATE_LIMIT_CHAT_MAX = '5'; // small, so the limit test is quick

const { io: connect } = require('socket.io-client');
const app = require('../src/app');
const { attachSocket } = require('../src/modules/chat/chat.socket');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Conversation = require('../src/modules/chat/conversation.model');
const Message = require('../src/modules/chat/message.model');

let server;
let io;
let origin;
const sockets = [];

before(async () => {
  await connectDB();
  await Promise.all([Message.syncIndexes(), Conversation.syncIndexes()]);
  server = http.createServer(app);
  io = attachSocket(server, { origins: '*' });
  await new Promise((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${server.address().port}`;
});
after(async () => {
  sockets.forEach((s) => s.disconnect());
  io.close();
  server.close();
  await disconnectDB();
});

const call = async (method, path, body, token) => {
  const res = await fetch(`${origin}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async () =>
  (await call('POST', '/auth/signup', { name: `C${n}`, email: `c${Date.now()}${n++}@t.dev`, password: 'chat-test-1' }))
    .data;

/** A connected socket for `user`, recording every 'presence' event it gets. */
async function openSocket(user) {
  const s = connect(origin, { path: '/socket.io', transports: ['websocket'], auth: { token: user.token } });
  sockets.push(s);
  s.presenceEvents = [];
  s.on('presence', (evt) => s.presenceEvents.push(evt));
  await new Promise((resolve, reject) => {
    s.once('connect', resolve);
    s.once('connect_error', reject);
  });
  return s;
}
const ask = (s, event, payload) => s.timeout(3000).emitWithAck(event, payload);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('online status goes only to people you chat with, and only they can ask for it', async () => {
  const me = await newUser();
  const friend = await newUser();
  const stranger = await newUser();
  const conv = (await call('POST', '/chat/conversations', { userId: friend.user._id }, me.token)).data.conversation;
  assert.ok(conv._id);

  const friendSocket = await openSocket(friend);
  const strangerSocket = await openSocket(stranger);
  const mySocket = await openSocket(me);
  await wait(200);

  const myId = String(me.user._id);
  assert.ok(friendSocket.presenceEvents.some((e) => e.userId === myId && e.online === true));
  assert.ok(!strangerSocket.presenceEvents.some((e) => e.userId === myId), 'stranger must not see it');

  // Asking: the friend can see I'm online; the stranger gets nothing back.
  assert.deepEqual((await ask(friendSocket, 'presence:query', { userIds: [myId] })).online, [myId]);
  assert.deepEqual((await ask(strangerSocket, 'presence:query', { userIds: [myId] })).online, []);

  // Going offline is shared the same way.
  mySocket.disconnect();
  await wait(200);
  assert.ok(friendSocket.presenceEvents.some((e) => e.userId === myId && e.online === false));
  assert.ok(!strangerSocket.presenceEvents.some((e) => e.userId === myId));
});

test('sending too fast is refused (socket and REST share one limit)', async () => {
  const me = await newUser();
  const friend = await newUser();
  const conv = (await call('POST', '/chat/conversations', { userId: friend.user._id }, me.token)).data.conversation;
  const s = await openSocket(me);

  // RATE_LIMIT_CHAT_MAX = 5: three over the socket, two over REST...
  for (let i = 0; i < 3; i += 1) {
    const res = await ask(s, 'message:send', { conversationId: conv._id, text: `hi ${i}`, clientId: `s${i}` });
    assert.equal(res.ok, true);
  }
  for (let i = 0; i < 2; i += 1) {
    const res = await call(
      'POST',
      `/chat/conversations/${conv._id}/messages`,
      { text: `r${i}`, clientId: `r${i}` },
      me.token
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
  }
  // ...then the 6th is refused either way, and nothing extra is saved.
  const overSocket = await ask(s, 'message:send', { conversationId: conv._id, text: 'too many', clientId: 'x' });
  assert.equal(overSocket.ok, false);
  assert.match(overSocket.error, /too fast/);
  const overRest = await call(
    'POST',
    `/chat/conversations/${conv._id}/messages`,
    { text: 'too many', clientId: 'y' },
    me.token
  );
  assert.equal(overRest.status, 429);
  assert.equal(await Message.countDocuments({ conversation: conv._id }), 5);
});
