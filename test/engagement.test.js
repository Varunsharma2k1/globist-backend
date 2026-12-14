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
  const cases = { 0: 0, 1: 1, 9: 1, 10: 10, 24: 10, 25: 25, 49: 25, 50: 50, 99: 50, 100: 100, 199: 100, 200: 200, 450: 400 };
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
  assert.equal(rows[0].pushedTier, 1, 'first push at 1 like; the next only at 10');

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

test('fail open: with Redis down, likes still succeed and counts come from Mongo', async () => {
  const { cache } = require('../src/infra/redis');
  const owner = await newUser();
  const fan = await newUser();
  const reel = await Reel.create({ user: owner.user._id, caption: 'x', location: 'Ooty', mediaUrl: 'https://x/o.mp4' });
  const id = String(reel._id);

  // Simulate a Redis outage: every counter command fails.
  const saved = { hashGetMany: cache.hashGetMany, hashIncr: cache.hashIncr };
  const down = async () => {
    throw new Error('Redis down (simulated)');
  };
  cache.hashGetMany = down;
  cache.hashIncr = down;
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
