// Sharing a tape into chats (the "send to" sheet). Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Follow = require('../src/modules/users/follow.model');
const Message = require('../src/modules/chat/message.model');
const Conversation = require('../src/modules/chat/conversation.model');
const Reel = require('../src/modules/reels/reel.model');

let server;
let base;
before(async () => {
  await connectDB();
  await Promise.all([Follow.syncIndexes(), Message.syncIndexes(), Conversation.syncIndexes()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  server.close();
  await disconnectDB();
});

const call = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async (name = `S${n}`) =>
  (
    await call('POST', '/auth/signup', {
      name,
      email: `s${Date.now()}${n++}@t.dev`,
      password: 'share-test-1',
    })
  ).data;
const newReel = (userId, extra = {}) =>
  Reel.create({ user: userId, caption: 'Waterfall', location: 'Meghalaya', mediaUrl: 'https://x/a.mp4', ...extra });

test('share a tape to someone you follow: lands in chat as a reel card', async () => {
  const me = await newUser('Asha');
  const friend = await newUser('Ravi');
  const reel = await newReel(friend.user._id);
  await call('POST', `/users/${friend.user._id}/follow`, null, me.token);

  const res = await call(
    'POST',
    `/reels/${reel._id}/share`,
    { userIds: [friend.user._id], text: 'we HAVE to go', clientId: 'abc' },
    me.token
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.sent.length, 1);
  assert.equal(res.data.failed.length, 0);
  assert.equal(res.data.shares, 1);
  assert.equal(res.data.sent[0].message.kind, 'reel');
  assert.equal(res.data.sent[0].message.reel.caption, 'Waterfall');
  assert.equal(res.data.sent[0].message.reel.creator.name, 'Ravi');

  // The friend sees it in their inbox and in the thread.
  const inbox = (await call('GET', '/chat/conversations', null, friend.token)).data.conversations;
  assert.equal(inbox[0].lastMessage.text, 'we HAVE to go');
  assert.equal(inbox[0].unread, 1);
  const thread = (await call('GET', `/chat/conversations/${inbox[0]._id}/messages`, null, friend.token)).data;
  assert.equal(thread.messages[0].kind, 'reel');
  assert.equal(thread.messages[0].reel.location, 'Meghalaya');

  // Retrying the same share (same clientId) doesn't post or count it twice.
  const retry = await call(
    'POST',
    `/reels/${reel._id}/share`,
    { userIds: [friend.user._id], text: 'we HAVE to go', clientId: 'abc' },
    me.token
  );
  assert.equal(retry.data.shares, 1);
  assert.equal(await Message.countDocuments({ conversation: inbox[0]._id }), 1);
});

test("can't share to a stranger; one bad recipient doesn't block the others", async () => {
  const me = await newUser();
  const follower = await newUser();
  const stranger = await newUser();
  const reel = await newReel(me.user._id);
  await call('POST', `/users/${me.user._id}/follow`, null, follower.token); // they follow me

  const res = await call(
    'POST',
    `/reels/${reel._id}/share`,
    { userIds: [follower.user._id, stranger.user._id] },
    me.token
  );
  assert.equal(res.data.sent.length, 1);
  assert.equal(res.data.failed.length, 1);
  assert.equal(res.data.failed[0].userId, stranger.user._id);
  assert.equal(await Conversation.countDocuments({ participants: stranger.user._id }), 0);
});

test('a deleted tape shows as unavailable in chat', async () => {
  const me = await newUser();
  const friend = await newUser();
  const reel = await newReel(me.user._id);
  await call('POST', `/users/${friend.user._id}/follow`, null, me.token);
  const res = await call('POST', `/reels/${reel._id}/share`, { userIds: [friend.user._id] }, me.token);
  const conv = res.data.sent[0].conversationId;

  await Reel.deleteOne({ _id: reel._id });
  const thread = (await call('GET', `/chat/conversations/${conv}/messages`, null, friend.token)).data;
  assert.equal(thread.messages[0].kind, 'reel');
  assert.equal(thread.messages[0].reel, null); // app shows "Tape unavailable"

  // And it can't be shared any more.
  assert.equal((await call('POST', `/reels/${reel._id}/share`, { userIds: [friend.user._id] }, me.token)).status, 404);
});

test('share input is checked: auth, empty, too many, unknown chat', async () => {
  const me = await newUser();
  const reel = await newReel(me.user._id);
  const path = `/reels/${reel._id}/share`;
  assert.equal((await call('POST', path, { userIds: [] })).status, 401);
  assert.equal((await call('POST', path, { userIds: [] }, me.token)).status, 400);
  const many = Array.from({ length: 16 }, (_, i) => `${'a'.repeat(22)}${String(i).padStart(2, '0')}`); // 16 ids
  assert.equal((await call('POST', path, { userIds: many }, me.token)).status, 400);

  // A chat I'm not part of → failed, not sent.
  const res = await call('POST', path, { conversationIds: ['bbbbbbbbbbbbbbbbbbbbbbbb'] }, me.token);
  assert.equal(res.data.sent.length, 0);
  assert.equal(res.data.failed[0].reason, 'Conversation not found');
});

test('share targets: recent chats first, then follows, each person once, searchable', async () => {
  const me = await newUser('Meera');
  const chatted = await newUser('Kabir');
  const followed = await newUser('Zoya');
  const follower = await newUser('Arjun');
  await call('POST', `/users/${chatted.user._id}/follow`, null, me.token);
  await call('POST', `/users/${followed.user._id}/follow`, null, me.token);
  await call('POST', `/users/${me.user._id}/follow`, null, follower.token);
  await call('POST', '/chat/conversations', { userId: chatted.user._id }, me.token);

  const { targets } = (await call('GET', '/chat/share-targets', null, me.token)).data;
  assert.deepEqual(
    targets.map((t) => t.name),
    ['Kabir', 'Zoya', 'Arjun']
  );
  assert.ok(targets[0].conversationId); // existing chat → send by conversationId
  assert.equal(targets[1].conversationId, null); // no chat yet → send by userId
  assert.equal(targets[1].userId, followed.user._id);

  const search = (await call('GET', '/chat/share-targets?q=zo', null, me.token)).data.targets;
  assert.deepEqual(
    search.map((t) => t.name),
    ['Zoya']
  );

  // Someone I both chat with and follow shows once, as the chat.
  const kabir = (await call('GET', '/chat/share-targets?q=kab', null, me.token)).data.targets;
  assert.deepEqual(
    kabir.map((t) => t.name),
    ['Kabir']
  );
  assert.ok(kabir[0].conversationId);

  // Typed symbols are plain text, not patterns: "." doesn't match every name.
  const dot = (await call('GET', '/chat/share-targets?q=.', null, me.token)).data.targets;
  assert.equal(dot.length, 0);
});

test('plain text messages still work and still need text', async () => {
  const me = await newUser();
  const other = await newUser();
  const conv = (await call('POST', '/chat/conversations', { userId: other.user._id }, me.token)).data.conversation;
  const ok = await call('POST', `/chat/conversations/${conv._id}/messages`, { text: 'hi' }, me.token);
  assert.equal(ok.status, 201);
  assert.equal(ok.data.message.kind, 'text');
  assert.equal((await call('POST', `/chat/conversations/${conv._id}/messages`, { text: '  ' }, me.token)).status, 400);
});

test('tape link: the app gets a link, and the page opens the app', async () => {
  const me = await newUser();
  const reel = await newReel(me.user._id, { caption: '<b>sunrise</b>' });
  const links = (await call('GET', `/reels/${reel._id}/link`)).data;
  assert.equal(links.appUrl, `triptape://reels/${reel._id}`);
  // A web link only when PUBLIC_BASE_URL is set (no reachable address otherwise).
  assert.ok(links.webUrl === null || links.webUrl.endsWith(`/t/${reel._id}`));

  const page = await fetch(base.replace(/\/api$/, '') + `/t/${reel._id}`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes(`triptape://reels/${reel._id}`));
  assert.ok(html.includes('&lt;b&gt;sunrise')); // caption is escaped, not run as HTML

  assert.equal((await fetch(base.replace(/\/api$/, '') + '/t/nope')).status, 404);
  assert.equal((await call('GET', '/reels/nope/link')).status, 404);
});
