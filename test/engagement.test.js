// Likes, comments and notifications are real and consistent. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.NOTIFY_BATCH_MS = '10'; // grouped notifications: a 10 ms batch window instead of 10 s

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Reel = require('../src/modules/reels/reel.model');
const Like = require('../src/modules/reels/like.model');
const Notification = require('../src/modules/notifications/notification.model');
const { flushCounters } = require('../src/modules/engagement/engagement.service');
const { QUEUES, registerWorker } = require('../src/infra/queue');
const { processGroupJob, tierFor } = require('../src/modules/notifications/grouped');
// The server registers its job handlers at startup; tests only load the app.
registerWorker(QUEUES.NOTIFY_GROUPS, processGroupJob);
// Counts live in Redis first; Mongo catches up on the worker's flush (every 60 s).
const savedReel = async (id) => {
  await flushCounters();
  return Reel.findById(id).lean();
};

let server;
let base;
before(async () => {
  await connectDB();
  await Promise.all([Like.syncIndexes(), Notification.syncIndexes()]);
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
const newUser = async () =>
  (
    await call('POST', '/auth/signup', {
      name: `E${n}`,
      email: `e${Date.now()}${n++}@t.dev`,
      password: 'engage-test-1',
    })
  ).data;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('likes count each person once, survive repeats, and notify the owner once', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Goa', mediaUrl: 'https://x/a.mp4' });
  const id = String(reel._id);

  assert.equal((await call('PUT', `/reels/${id}/like`)).status, 401);
  const taps = await Promise.all([1, 2, 3].map(() => call('PUT', `/reels/${id}/like`, null, fan.token))); // rapid taps
  assert.ok(
    taps.every((t) => t.data.likes === 1),
    'every tap reports the one like'
  );
  assert.equal((await savedReel(id)).likes, 1);
  assert.deepEqual((await call('GET', '/reels/liked-ids', null, fan.token)).data, [id]);

  await call('DELETE', `/reels/${id}/like`, null, fan.token);
  assert.equal((await call('DELETE', `/reels/${id}/like`, null, fan.token)).data.likes, 0);
  assert.equal((await savedReel(id)).likes, 0);
  await call('PUT', `/reels/${id}/like`, null, fan.token); // like again
  await sleep(300); // grouped notifications are written by a batch job, a moment later
  assert.equal(await Notification.countDocuments({ user: owner.user._id, type: 'like' }), 1);

  // Feeds never expose who liked what.
  const feed = (await call('GET', '/reels/user/' + owner.user._id)).data;
  assert.equal(feed[0].likedBy, undefined);
});

test('comments: stored, counted, notify the owner, deletable by author or tape owner', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const stranger = await newUser();
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Leh', mediaUrl: 'https://x/b.mp4' });
  const id = String(reel._id);

  assert.equal((await call('POST', `/reels/${id}/comments`, { text: '   ' }, fan.token)).status, 400);
  const c = (await call('POST', `/reels/${id}/comments`, { text: 'Stunning! 😍' }, fan.token)).data;
  assert.equal(c.user.name, fan.user.name);
  assert.equal(c.user.email, undefined);
  assert.equal((await savedReel(id)).comments, 1);
  const list = (await call('GET', `/reels/${id}/comments`)).data;
  assert.equal(list[0].text, 'Stunning! 😍');

  assert.equal((await call('DELETE', `/reels/comments/${c._id}`, null, stranger.token)).status, 403);
  assert.equal((await call('DELETE', `/reels/comments/${c._id}`, null, owner.token)).status, 200);
  assert.equal((await savedReel(id)).comments, 0);
  await sleep(50);
  assert.equal(await Notification.countDocuments({ user: owner.user._id, type: 'comment' }), 1);
});

test('notifications list, unread count and mark read; nothing for your own actions', async () => {
  const me = await newUser();
  const them = await newUser();
  await call('POST', `/users/${me.user._id}/follow`, null, them.token);
  const mine = await Reel.create({ user: me.user._id, caption: 'x', location: 'Goa', mediaUrl: 'https://x/c.mp4' });
  await call('PUT', `/reels/${mine._id}/like`, null, me.token); // own like: no notification
  await sleep(300); // the follow is batched, so its row appears a moment later

  const list = (await call('GET', '/notifications', null, me.token)).data;
  assert.deepEqual(
    list.map((x) => x.type),
    ['follow']
  );
  assert.equal(list[0].actor.name, them.user.name);
  assert.equal((await call('GET', '/notifications/unread-count', null, me.token)).data.count, 1);
  await call('POST', '/notifications/read', null, me.token);
  assert.equal((await call('GET', '/notifications/unread-count', null, me.token)).data.count, 0);
  assert.equal((await call('GET', '/notifications')).status, 401);
});

test('surprise moments: first-like milestone, then trending after a burst (once)', async () => {
  const owner = await newUser();
  const fans = [await newUser(), await newUser(), await newUser(), await newUser()];
  const reel = await Reel.create({
    user: owner.user._id,
    caption: 'x',
    location: 'Manali, Himachal Pradesh',
    mediaUrl: 'https://x/m.mp4',
  });
  const id = String(reel._id);

  for (const f of fans) {
    await call('PUT', `/reels/${id}/like`, null, f.token);
    await sleep(80); // notifications are fire-and-forget
  }
  await sleep(300);
  const notes = await Notification.find({ user: owner.user._id }).lean();
  const milestone = notes.filter((x) => x.type === 'milestone');
  const trending = notes.filter((x) => x.type === 'trending');
  assert.deepEqual(
    milestone.map((x) => x.text),
    ['Your Manali tape just got its first like 🎉']
  );
  assert.equal(trending.length, 1, 'trending fires once, not on every like');
  assert.match(trending[0].text, /^Your Manali tape is taking off 🔥 \d likes in the last hour$/);
});

test('push thresholds: 1, 10, 25, 50, then doubling', () => {
  const cases = {
    0: 0,
    1: 1,
    9: 1,
    10: 10,
    24: 10,
    25: 25,
    49: 25,
    50: 50,
    99: 50,
    100: 100,
    199: 100,
    200: 200,
    450: 400,
  };
  for (const [count, tier] of Object.entries(cases)) assert.equal(tierFor(Number(count)), tier, `count ${count}`);
});

test('likes are grouped: one row "X and N others", bumped and unread again on new likes', async () => {
  const owner = await newUser();
  const fans = [await newUser(), await newUser(), await newUser()];
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Goa', mediaUrl: 'https://x/g.mp4' });
  const id = String(reel._id);

  // Three likes inside one batch window → one row.
  await Promise.all(fans.map((f) => call('PUT', `/reels/${id}/like`, null, f.token)));
  await sleep(100);
  let rows = await Notification.find({ user: owner.user._id, type: 'like' }).lean();
  assert.equal(rows.length, 1, 'one grouped row, not one per like');
  assert.equal(rows[0].count, 3);
  assert.equal(rows[0].actors.length, 3);
  assert.equal(rows[0].pushedTier || 0, 0, 'likes stay in the inbox: no push');

  // Owner reads it; a new like later bumps the same row and makes it unread.
  await call('POST', '/notifications/read', null, owner.token);
  const late = await newUser();
  await call('PUT', `/reels/${id}/like`, null, late.token);
  await sleep(100);
  rows = await Notification.find({ user: owner.user._id, type: 'like' }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 4);
  assert.equal(rows[0].read, false);
  assert.equal(String(rows[0].actor), String(late.user._id), 'newest liker shown first');

  const list = (await call('GET', '/notifications', null, owner.token)).data;
  const likeRow = list.find((x) => x.type === 'like');
  assert.equal(likeRow.count, 4);
  assert.equal(likeRow.actors[0].name, late.user.name);
});

test('likes: someone the owner follows is named first, even if others liked later', async () => {
  const owner = await newUser();
  const friend = await newUser();
  const strangers = [await newUser(), await newUser()];
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Leh', mediaUrl: 'https://x/l.mp4' });
  const id = String(reel._id);
  await call('POST', `/users/${friend.user._id}/follow`, null, owner.token);

  // The friend likes FIRST; two strangers like after (so they're newer).
  await call('PUT', `/reels/${id}/like`, null, friend.token);
  for (const s of strangers) await call('PUT', `/reels/${id}/like`, null, s.token);
  await sleep(100);

  const row = await Notification.findOne({ user: owner.user._id, type: 'like' }).lean();
  assert.equal(row.count, 3);
  assert.equal(String(row.actor), String(friend.user._id), 'the person you follow is named');
  assert.equal(String(row.actors[0]), String(friend.user._id));
  assert.equal(row.actors.length, 3, 'strangers are still listed after');
});

test('fail open: with Redis down, likes still succeed and counts come from Mongo', async () => {
  const { cache } = require('../src/infra/redis');
  const owner = await newUser();
  const fan = await newUser();
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Ooty', mediaUrl: 'https://x/o.mp4' });
  const id = String(reel._id);

  // Simulate a Redis outage: every counter command fails.
  const saved = { hashGetMany: cache.hashGetMany, hashIncrExisting: cache.hashIncrExisting };
  const down = async () => {
    throw new Error('Redis down (simulated)');
  };
  cache.hashGetMany = down;
  cache.hashIncrExisting = down;
  try {
    const res = await call('PUT', `/reels/${id}/like`, null, fan.token);
    assert.equal(res.status, 200, 'the like is not lost because Redis is down');
    assert.equal(res.data.likes, 1, 'counted with $inc on the reel in Mongo');
    assert.equal(await Like.countDocuments({ reel: id }), 1);
    const list = await call('GET', `/reels/user/${owner.user._id}`);
    assert.equal(list.status, 200, 'feeds still load, with Mongo counts');
  } finally {
    Object.assign(cache, saved);
  }
  // Redis is back: the flush recounts from the Like rows (the truth).
  assert.equal((await savedReel(id)).likes, 1);
});

test('comments: a retried post (same clientId) never makes a duplicate', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const reel = await Reel.create({
    user: owner.user._id,
    caption: 'x',
    location: 'Coorg',
    mediaUrl: 'https://x/k.mp4',
  });
  const id = String(reel._id);
  const body = { text: 'Take me there!', clientId: 'c-123-abc' };

  // Three copies at once, like a phone retrying on bad signal.
  const sent = await Promise.all([1, 2, 3].map(() => call('POST', `/reels/${id}/comments`, body, fan.token)));
  assert.ok(sent.every((r) => r.status === 201));
  assert.equal(new Set(sent.map((r) => r.data._id)).size, 1, 'all retries get the same comment');
  const ReelComment = require('../src/modules/reels/comment.model');
  assert.equal(await ReelComment.countDocuments({ reel: id }), 1);
  assert.equal((await savedReel(id)).comments, 1);
});

test('comments: replies are one level deep, counted, and deleted with their thread', async () => {
  const owner = await newUser();
  const a = await newUser();
  const b = await newUser();
  const reel = await Reel.create({
    user: owner.user._id,
    caption: 'x',
    location: 'Hampi',
    mediaUrl: 'https://x/h.mp4',
  });
  const id = String(reel._id);

  const top = (await call('POST', `/reels/${id}/comments`, { text: 'Best sunset?' }, a.token)).data;
  const r1 = (await call('POST', `/reels/${id}/comments`, { text: 'Hemakuta hill', parentId: top._id }, b.token)).data;
  // Replying to a reply joins the same thread.
  const r2 = (await call('POST', `/reels/${id}/comments`, { text: '@b agreed', parentId: r1._id }, owner.token)).data;
  assert.equal(String(r1.parent), top._id);
  assert.equal(String(r2.parent), top._id);

  const list = (await call('GET', `/reels/${id}/comments`)).data;
  assert.equal(list.length, 1, 'replies are not listed as top-level comments');
  assert.equal(list[0].replyCount, 2);
  const replies = (await call('GET', `/reels/comments/${top._id}/replies`)).data;
  assert.deepEqual(
    replies.map((r) => r.text),
    ['Hemakuta hill', '@b agreed'],
    'oldest first'
  );
  assert.equal((await savedReel(id)).comments, 3, 'the tape counts replies too');

  await sleep(100);
  assert.ok(
    await Notification.exists({ user: a.user._id, type: 'comment_reply' }),
    'thread author told about the reply'
  );

  // The tape owner deletes the thread: comment + both replies go.
  assert.equal((await call('DELETE', `/reels/comments/${top._id}`, null, owner.token)).status, 200);
  assert.equal((await call('GET', `/reels/${id}/comments`)).data.length, 0);
  assert.equal((await savedReel(id)).comments, 0);
});

test('comments: likes are idempotent, counted once, and shown as likedByMe', async () => {
  const owner = await newUser();
  const author = await newUser();
  const fans = [await newUser(), await newUser()];
  const reel = await Reel.create({
    user: owner.user._id,
    caption: 'x',
    location: 'Gokarna',
    mediaUrl: 'https://x/q.mp4',
  });
  const c = (await call('POST', `/reels/${reel._id}/comments`, { text: 'Om beach!' }, author.token)).data;

  const taps = await Promise.all(
    [1, 2, 3].map(() => call('PUT', `/reels/comments/${c._id}/like`, null, fans[0].token))
  );
  assert.ok(
    taps.every((t) => t.data.likes === 1),
    'rapid taps count once'
  );
  assert.equal((await call('PUT', `/reels/comments/${c._id}/like`, null, fans[1].token)).data.likes, 2);

  const asFan = (await call('GET', `/reels/${reel._id}/comments`, null, fans[0].token)).data;
  assert.equal(asFan[0].likes, 2);
  assert.equal(asFan[0].likedByMe, true);
  assert.equal((await call('GET', `/reels/${reel._id}/comments`, null, owner.token)).data[0].likedByMe, false);

  assert.equal((await call('DELETE', `/reels/comments/${c._id}/like`, null, fans[0].token)).data.likes, 1);
  assert.equal(
    (await call('DELETE', `/reels/comments/${c._id}/like`, null, fans[0].token)).data.likes,
    1,
    'unlike twice is harmless'
  );

  await sleep(150); // the grouped "liked your comment" row is written by the batch job
  const row = await Notification.findOne({ user: author.user._id, type: 'comment_like' }).lean();
  assert.ok(row, 'author gets a grouped notification');
  assert.equal(row.text, 'Om beach!');
});

test('comments: pages never skip or repeat (cursor = createdAt + id)', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const reel = await Reel.create({
    user: owner.user._id,
    caption: 'x',
    location: 'Spiti',
    mediaUrl: 'https://x/s.mp4',
  });
  const ReelComment = require('../src/modules/reels/comment.model');
  const at = new Date();
  // 5 comments saved in the SAME millisecond: only the id can order them.
  await ReelComment.insertMany(
    [1, 2, 3, 4, 5].map((i) => ({ reel: reel._id, user: fan.user._id, text: `c${i}`, createdAt: at }))
  );

  const seen = [];
  let cursor = '';
  for (let page = 0; page < 5; page++) {
    const q = cursor ? `?limit=2&before=${encodeURIComponent(cursor)}` : '?limit=2';
    const list = (await call('GET', `/reels/${reel._id}/comments${q}`)).data;
    if (!list.length) break;
    seen.push(...list.map((c) => c.text));
    const last = list[list.length - 1];
    cursor = `${new Date(last.createdAt).toISOString()}_${last._id}`;
  }
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5, 'no comment repeated or skipped');
});
