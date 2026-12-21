// Cursor pagination for every scrolling list: chats, messages, notifications,
// community posts and comments. Run: npm test
//
// Each test makes more rows than fit on one page, then walks the pages with
// `nextCursor` and checks: every row comes back exactly once, in order, and
// the last page says nextCursor: null. Several tests save many rows in the
// SAME millisecond, the case a date-only cursor gets wrong.
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const mongoose = require('mongoose');
const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Conversation = require('../src/modules/chat/conversation.model');
const Message = require('../src/modules/chat/message.model');
const Notification = require('../src/modules/notifications/notification.model');
const { CommunityPost, CommunityComment } = require('../src/modules/communities/community.models');
const { CATALOG } = require('../src/modules/communities/communities.catalog');

let server;
let base;
before(async () => {
  await connectDB();
  await Promise.all([Conversation.syncIndexes(), Message.syncIndexes(), Notification.syncIndexes()]);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  server.close();
  await disconnectDB();
});

const call = async (path, token) => {
  const res = await fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async (name = `P${n}`) => {
  const res = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, email: `p${Date.now()}${n++}@t.dev`, password: 'page-test-1' }),
  });
  return res.json();
};

/**
 * Follows `nextCursor` until the end. `url(cursor)` builds each request;
 * `items(data)` picks the rows out of the answer. Returns every row, in order.
 */
async function walk(url, items, token) {
  const all = [];
  let cursor = null;
  for (let pages = 0; pages < 50; pages += 1) {
    const { status, data } = await call(url(cursor), token);
    assert.equal(status, 200);
    all.push(...items(data));
    if (!data.nextCursor) return { all, pages: pages + 1 };
    cursor = data.nextCursor;
  }
  throw new Error('never reached the last page');
}
const ids = (rows) => rows.map((r) => String(r._id));
const noRepeats = (rows) => assert.equal(new Set(ids(rows)).size, rows.length, 'a row came back twice');

test('chat messages: every message once, newest page first, even in the same millisecond', async () => {
  const me = await newUser();
  const other = await newUser();
  const conv = await Conversation.create({
    participants: [me.user._id, other.user._id],
    pairKey: [me.user._id, other.user._id].sort().join(':'),
  });
  const sameMs = new Date('2026-01-01T10:00:00.000Z');
  // 25 messages in ONE millisecond, plus 10 a bit later: 35 in all.
  await Message.insertMany([
    ...Array.from({ length: 25 }, (_, i) => ({
      conversation: conv._id,
      sender: me.user._id,
      text: `s${i}`,
      clientId: `s${i}`,
      createdAt: sameMs,
    })),
    ...Array.from({ length: 10 }, (_, i) => ({
      conversation: conv._id,
      sender: other.user._id,
      text: `l${i}`,
      clientId: `l${i}`,
      createdAt: new Date(sameMs.getTime() + 1000 * (i + 1)),
    })),
  ]);

  const { all, pages } = await walk(
    (c) => `/chat/conversations/${conv._id}/messages?limit=10${c ? `&before=${encodeURIComponent(c)}` : ''}`,
    (d) => d.messages.slice().reverse(), // each page comes oldest-first; walk newest → oldest
    me.token
  );
  assert.equal(all.length, 35);
  noRepeats(all);
  assert.equal(pages, 4);
  assert.equal(all[0].text, 'l9'); // the newest message first
});

test('inbox chat list: pages by latest activity, old app builds still get one list', async () => {
  const me = await newUser();
  const start = Date.now();
  for (let i = 0; i < 7; i += 1) {
    const other = await newUser();
    await Conversation.create({
      participants: [me.user._id, other.user._id],
      pairKey: [me.user._id, other.user._id].sort().join(':'),
      updatedAt: new Date(start - i * 1000), // chat 0 = most recent
    });
  }

  const { all, pages } = await walk(
    (c) => `/chat/conversations?limit=3${c ? `&cursor=${encodeURIComponent(c)}` : ''}`,
    (d) => d.conversations,
    me.token
  );
  assert.equal(all.length, 7);
  assert.equal(pages, 3);
  noRepeats(all);
  const times = all.map((c) => new Date(c.updatedAt).getTime());
  assert.deepEqual(
    times,
    [...times].sort((a, b) => b - a)
  ); // newest activity first

  // No limit/cursor (older app builds): everything at once, nextCursor null.
  const old = await call('/chat/conversations', me.token);
  assert.equal(old.data.conversations.length, 7);
  assert.equal(old.data.nextCursor, null);
});

test('notifications: pages by latest activity; old app builds still get an array', async () => {
  const me = await newUser();
  const sameMs = new Date();
  await Notification.insertMany(
    Array.from({ length: 23 }, (_, i) => ({
      user: me.user._id,
      type: 'milestone',
      text: `n${i}`,
      lastActivityAt: i < 15 ? sameMs : new Date(sameMs.getTime() - i * 1000), // 15 in one ms
    }))
  );

  const { all, pages } = await walk(
    (c) => `/notifications?paged=1&limit=10${c ? `&cursor=${encodeURIComponent(c)}` : ''}`,
    (d) => d.notifications,
    me.token
  );
  assert.equal(all.length, 23);
  assert.equal(pages, 3);
  noRepeats(all);

  const old = await call('/notifications', me.token);
  assert.ok(Array.isArray(old.data));
  assert.equal(old.data.length, 23);
});

test('community posts (newest first) and a post’s comments (oldest first) page through', async () => {
  const slug = Object.keys(CATALOG)[0];
  const author = await newUser();
  const sameMs = new Date();
  // Unique text per run: other tests may post in the same community.
  const tag = new mongoose.Types.ObjectId().toString();
  const posts = await CommunityPost.insertMany(
    Array.from({ length: 12 }, (_, i) => ({
      community: slug,
      user: author.user._id,
      title: `${tag} ${i}`,
      createdAt: new Date(sameMs.getTime() + 60_000), // newest in the community, all in one ms
    }))
  );

  const { all } = await walk(
    (c) => `/communities/${slug}/posts?paged=1&limit=5${c ? `&cursor=${encodeURIComponent(c)}` : ''}`,
    (d) => d.posts
  );
  noRepeats(all);
  const mine = all.filter((p) => p.title.startsWith(tag));
  assert.equal(mine.length, 12);
  assert.deepEqual(
    ids(all.slice(0, 12)).sort(),
    ids(posts).sort() // ours are the newest, so they're the first 12
  );

  // Comments on one post: 31 in one millisecond; post page shows 30, the rest follows.
  const post = posts[0];
  await CommunityComment.insertMany(
    Array.from({ length: 31 }, (_, i) => ({ post: post._id, user: author.user._id, text: `c${i}`, createdAt: sameMs }))
  );
  const first = await call(`/communities/posts/${post._id}?paged=1`);
  assert.equal(first.data.comments.length, 30);
  assert.ok(first.data.commentsNextCursor);
  const rest = await call(
    `/communities/posts/${post._id}/comments?after=${encodeURIComponent(first.data.commentsNextCursor)}`
  );
  assert.equal(rest.data.comments.length, 1);
  assert.equal(rest.data.nextCursor, null);
  noRepeats([...first.data.comments, ...rest.data.comments]);
});

test('a bad cursor just starts from the first page', async () => {
  const me = await newUser();
  const res = await call('/notifications?paged=1&cursor=not-a-cursor', me.token);
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.data.notifications));
});
