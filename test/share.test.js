// Sharing a tape into chats (the "send to" sheet). Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
// Local disk for uploads: tests must never write to the real R2 buckets.
for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT', 'CDN_BASE_URL']) {
  process.env[k] = ' '; // set (so a local .env can't fill it) but blank once trimmed
}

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

test('share a trip and a stay into a group chat and a 1:1: cards, hidden listings refused', async () => {
  const Agency = require('../src/modules/trips/agency.model');
  const Trip = require('../src/modules/trips/trip.model');
  const { Stay } = require('../src/modules/stays/stay.models');
  const me = await newUser('Meera');
  const friend = await newUser('Kabir');
  await call('POST', `/users/${friend.user._id}/follow`, null, me.token);

  const ownerA = await newUser('Owner A');
  const agency = await Agency.create({ name: `Peak ${n}`, owner: ownerA.user._id, isVerified: true });
  const trip = await Trip.create({
    agency: agency._id,
    name: 'Spiti Circuit',
    pricePerPerson: 18999,
    duration: 7,
    places: ['Kaza'],
    photos: ['https://x/spiti.jpg'],
  });
  const stay = await Stay.create({
    agency: agency._id,
    name: 'Kaza Bunks',
    location: 'Kaza, Himachal',
    status: 'live',
    startingPrice: 699,
    photos: ['https://x/bunks.jpg'],
  });

  // A 1:1 by person.
  let res = await call(
    'POST',
    '/chat/share',
    { kind: 'trip', id: trip._id, userIds: [friend.user._id], text: 'this one?' },
    me.token
  );
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.sent.length, 1);
  const card = res.data.sent[0].message.trip;
  assert.equal(res.data.sent[0].message.kind, 'trip');
  assert.equal(card.title, 'Spiti Circuit');
  assert.equal(card.price, 18999);
  assert.equal(card.days, 7);
  assert.equal(card.agency.name, agency.name);

  // Into an existing chat (works the same for a group plan chat: any chat I'm in).
  const convId = res.data.sent[0].conversationId;
  res = await call('POST', '/chat/share', { kind: 'stay', id: stay._id, conversationIds: [convId] }, me.token);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.sent.length, 1, JSON.stringify(res.data.failed));
  assert.equal(res.data.sent[0].message.stay.name, 'Kaza Bunks');
  assert.equal(res.data.sent[0].message.stay.price, 699);

  // The friend sees both cards in the thread, and the inbox preview.
  const thread = (await call('GET', `/chat/conversations/${convId}/messages`, null, friend.token)).data.messages;
  assert.deepEqual(
    thread.map((m) => m.kind),
    ['trip', 'stay']
  );
  assert.equal(thread[0].trip.title, 'Spiti Circuit');
  const row = (await call('GET', '/chat/conversations', null, friend.token)).data.conversations.find(
    (c) => String(c._id) === convId
  );
  assert.equal(row.lastMessage.text, 'Shared a stay');

  // Paused later: the card turns into "unavailable" (null), never a stale price.
  await Trip.updateOne({ _id: trip._id }, { status: 'paused' });
  const later = (await call('GET', `/chat/conversations/${convId}/messages`, null, friend.token)).data.messages;
  assert.equal(later[0].trip, null);

  // Hidden listings can't be shared: paused trip, draft stay, unapproved business.
  assert.equal(
    (await call('POST', '/chat/share', { kind: 'trip', id: trip._id, conversationIds: [convId] }, me.token)).status,
    404
  );
  const draft = await Stay.create({ agency: agency._id, name: 'Draft', status: 'draft' });
  assert.equal(
    (await call('POST', '/chat/share', { kind: 'stay', id: draft._id, conversationIds: [convId] }, me.token)).status,
    404
  );
  const ownerB = await newUser('Owner B');
  const unapproved = await Agency.create({ name: `New ${n}`, owner: ownerB.user._id, isVerified: false });
  const hiddenTrip = await Trip.create({ agency: unapproved._id, name: 'Secret', pricePerPerson: 1, duration: 1 });
  assert.equal(
    (await call('POST', '/chat/share', { kind: 'trip', id: hiddenTrip._id, conversationIds: [convId] }, me.token))
      .status,
    404
  );

  // Bad input.
  assert.equal((await call('POST', '/chat/share', { kind: 'trip', id: trip._id, userIds: [] })).status, 401);
  assert.equal(
    (await call('POST', '/chat/share', { kind: 'hotel', id: stay._id, conversationIds: [convId] }, me.token)).status,
    400
  );
  // One message can't carry two things.
  assert.equal(
    (await call('POST', `/chat/conversations/${convId}/messages`, { tripId: trip._id, stayId: stay._id }, me.token))
      .status,
    400
  );
});

test('photos in chat: private upload, signed expiring link, only your own uploads', async () => {
  const me = await newUser('Pia');
  const friend = await newUser('Om');
  await call('POST', `/users/${friend.user._id}/follow`, null, me.token);
  const conv = (await call('POST', '/chat/conversations', { userId: friend.user._id }, me.token)).data.conversation;

  // 1. Upload link: private bucket, size-locked, no public URL.
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
  const target = (
    await call('POST', '/media/chat-photo-upload-url', { contentType: 'image/jpeg', size: bytes.length }, me.token)
  ).data;
  assert.match(target.key, new RegExp(`^chat/${me.user._id}/[a-f0-9]{24}\\.jpg$`));
  assert.equal(target.publicUrl, undefined, 'never a public URL');
  assert.equal(
    (await call('POST', '/media/chat-photo-upload-url', { contentType: 'image/gif', size: 10 }, me.token)).status,
    400
  );

  // Not uploaded yet → refused.
  const early = await call(
    'POST',
    `/chat/conversations/${conv._id}/messages`,
    { image: { key: target.key } },
    me.token
  );
  assert.equal(early.status, 400);

  // 2. PUT the bytes (local stand-in for R2).
  const put = await fetch(base.replace(/\/api$/, '') + target.uploadUrl, {
    method: 'PUT',
    headers: target.headers,
    body: bytes,
  });
  assert.equal(put.status, 200);

  // 3. Send it with a caption.
  const sent = await call(
    'POST',
    `/chat/conversations/${conv._id}/messages`,
    { image: { key: target.key, width: 1200, height: 900 }, text: 'view from the top', clientId: 'p1' },
    me.token
  );
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
  assert.equal(sent.data.message.kind, 'image');
  assert.equal(sent.data.message.image.width, 1200);
  assert.equal(sent.data.message.image.key, undefined, 'the storage key stays on the server');

  // 4. The friend sees it with a signed link that opens the photo.
  const thread = (await call('GET', `/chat/conversations/${conv._id}/messages`, null, friend.token)).data.messages;
  const photo = thread.find((m) => m.kind === 'image');
  assert.ok(photo.image.url.includes('sig='));
  const host = base.replace(/\/api$/, '');
  const got = await fetch(host + photo.image.url);
  assert.equal(got.status, 200);
  assert.equal(Buffer.from(await got.arrayBuffer()).length, bytes.length);
  const inbox = (await call('GET', '/chat/conversations', null, friend.token)).data.conversations;
  assert.equal(inbox.find((c) => String(c._id) === String(conv._id)).lastMessage.text, 'view from the top');

  // A tampered link, or the raw file path, doesn't open it.
  assert.equal((await fetch(host + photo.image.url.replace(/sig=[a-f0-9]{4}/, 'sig=0000'))).status, 403);
  assert.equal((await fetch(`${host}/uploads/raw/${target.key}`)).status, 404);

  // Someone else's photo can't be sent (the friend reusing my key).
  const stolen = await call(
    'POST',
    `/chat/conversations/${conv._id}/messages`,
    { image: { key: target.key } },
    friend.token
  );
  assert.equal(stolen.status, 400);
  // Any other link is refused too.
  const other = await call(
    'POST',
    `/chat/conversations/${conv._id}/messages`,
    { image: { key: `reels/${me.user._id}/aaaaaaaaaaaaaaaaaaaaaaaa.jpg` } },
    me.token
  );
  assert.equal(other.status, 400);
});

test('delete messages: for everyone (own only, wipes the photo), for me (hidden just for you)', async () => {
  const me = await newUser('Dev');
  const friend = await newUser('Nia');
  await call('POST', `/users/${friend.user._id}/follow`, null, me.token);
  const conv = (await call('POST', '/chat/conversations', { userId: friend.user._id }, me.token)).data.conversation;
  const host = base.replace(/\/api$/, '');
  const say = async (who, text, extra = {}) =>
    (
      await call(
        'POST',
        `/chat/conversations/${conv._id}/messages`,
        { text, clientId: `${text}-${n++}`, ...extra },
        who.token
      )
    ).data.message;

  // A photo, then a text (the latest).
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const target = (
    await call('POST', '/media/chat-photo-upload-url', { contentType: 'image/jpeg', size: bytes.length }, me.token)
  ).data;
  await fetch(host + target.uploadUrl, { method: 'PUT', headers: target.headers, body: bytes });
  const photo = await say(me, '', { image: { key: target.key } });
  const mine = await say(me, 'oops wrong chat');
  const theirs = await say(friend, 'hello');
  const del = (who, id, scope) =>
    call('DELETE', `/chat/conversations/${conv._id}/messages/${id}?for=${scope}`, null, who.token);

  // Can't delete someone else's message for everyone.
  assert.equal((await del(me, theirs._id, 'everyone')).status, 403);

  // Delete my photo for everyone: wiped, file gone, link no longer works.
  const linkBefore = (
    await call('GET', `/chat/conversations/${conv._id}/messages`, null, friend.token)
  ).data.messages.find((m) => String(m._id) === String(photo._id)).image.url;
  assert.equal((await del(me, photo._id, 'everyone')).status, 200);
  assert.equal((await del(me, photo._id, 'everyone')).status, 200, 'safe to repeat');
  let thread = (await call('GET', `/chat/conversations/${conv._id}/messages`, null, friend.token)).data.messages;
  const gone = thread.find((m) => String(m._id) === String(photo._id));
  assert.equal(gone.deleted, true);
  assert.equal(gone.image, undefined);
  assert.equal((await fetch(host + linkBefore)).status, 404, 'the file is deleted');

  // Delete "hello" for me: hidden for me only.
  assert.equal((await del(me, theirs._id, 'me')).status, 200);
  thread = (await call('GET', `/chat/conversations/${conv._id}/messages`, null, me.token)).data.messages;
  assert.ok(!thread.some((m) => String(m._id) === String(theirs._id)));
  thread = (await call('GET', `/chat/conversations/${conv._id}/messages`, null, friend.token)).data.messages;
  assert.ok(
    thread.some((m) => String(m._id) === String(theirs._id)),
    'the friend still sees it'
  );
  assert.ok(
    thread.every((m) => m.hiddenFor === undefined),
    'who hid what is never sent'
  );

  // Deleting the latest message updates the inbox preview.
  const last = await say(me, 'secret');
  await del(me, last._id, 'everyone');
  const row = (await call('GET', '/chat/conversations', null, friend.token)).data.conversations.find(
    (c) => String(c._id) === String(conv._id)
  );
  assert.equal(row.lastMessage.text, 'This message was deleted');
  assert.ok(mine);

  // Outsiders can't touch it.
  const stranger = await newUser('Zed');
  assert.equal((await del(stranger, mine._id, 'me')).status, 404);
});
