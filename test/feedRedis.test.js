// The Redis feed (index + cards + live counters), on the in-memory fallback,
// which runs the same code as real Redis. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
// In-memory fallback by default; TEST_REDIS_URL=redis://… runs the same tests on real Redis.
process.env.REDIS_URL = process.env.TEST_REDIS_URL || '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const redis = require('../src/infra/redis');
const queue = require('../src/infra/queue');
const Reel = require('../src/modules/reels/reel.model');
const Like = require('../src/modules/reels/like.model');
const feed = require('../src/modules/feed/feed.service');
const counters = require('../src/modules/reels/counters');
const reelCards = require('../src/modules/reels/reelCards');
const { flushCounters } = require('../src/modules/engagement/engagement.service');

let server;
let base;
let me; // { token, user }

const call = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const feedIds = async () => (await call('GET', '/feed?limit=30')).data.reels.map((r) => String(r._id));
const inFeed = async (id) => (await call('GET', '/feed?limit=30')).data.reels.find((r) => String(r._id) === id);

before(async () => {
  await connectDB();
  if (redis.enabled()) {
    await redis.whenReady();
    await redis.getRedis().flushdb(); // a clean slate (use a throwaway Redis!)
  }
  await Like.syncIndexes();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  me = (
    await call('POST', '/auth/signup', { name: 'Redis Feed', email: `rf${Date.now()}@t.dev`, password: 'redis-feed-1' })
  ).data;
  // Two reels written straight to Mongo (like a seed script: no feed hooks).
  await Reel.create([
    { user: me.user._id, caption: 'older', mediaUrl: '/uploads/a.mp4', createdAt: new Date(Date.now() - 60000) },
    { user: me.user._id, caption: 'newer', mediaUrl: '/uploads/b.mp4' },
  ]);
});
after(async () => {
  server?.close();
  await disconnectDB();
  await Promise.all([queue.close(), redis.close()]);
});

test('first read fills the index from Mongo; a new tape shows at the top at once', async () => {
  const first = await call('GET', '/feed?limit=30');
  assert.deepEqual(
    first.data.reels.map((r) => r.caption),
    ['newer', 'older']
  );

  // The index is fresh now (no refill for 10 min), so this only shows up
  // because the create route calls feed.onReelReady.
  const posted = await call('POST', '/reels', { caption: 'just posted', mediaUrl: '/uploads/c.mp4' }, me.token);
  assert.equal(posted.status, 201);
  assert.equal((await feedIds())[0], String(posted.data._id));
});

test('likes and views show live in the feed; Mongo catches up on the flush', async () => {
  const id = (await feedIds())[0];
  await call('PUT', `/reels/${id}/like`, null, me.token);
  await call('POST', '/engagement/batch', { views: [id, id, id] });

  const live = await inFeed(id);
  assert.equal(live.likes, 1);
  assert.equal(live.views, 3);
  assert.equal(live.likedByMe, undefined, 'guest request: no likedByMe');
  assert.equal((await Reel.findById(id).lean()).likes, 0, 'Mongo not written per like');

  await flushCounters();
  const saved = await Reel.findById(id).lean();
  assert.equal(saved.likes, 1);
  assert.equal(saved.views, 3);
});

test('the flush recounts likes from the Like rows, so a wrong live count heals', async () => {
  const id = (await feedIds())[0];
  await counters.bump(id, 'likes', 5); // pretend Redis drifted: 1 real like, shows 6
  assert.equal((await inFeed(id)).likes, 6);
  await counters.recountSoon([id]); // it was recounted a moment ago; pretend an hour has passed
  await flushCounters();
  assert.equal((await Reel.findById(id).lean()).likes, 1);
  assert.equal((await inFeed(id)).likes, 1);
});

test('cards are cached; onReelReady refreshes one', async () => {
  const id = (await feedIds())[0];
  await Reel.updateOne({ _id: id }, { caption: 'edited in Mongo' });
  assert.equal((await inFeed(id)).caption, 'just posted', 'served from the card cache');
  await feed.onReelReady(await Reel.findById(id).lean());
  assert.equal((await inFeed(id)).caption, 'edited in Mongo');
});

test('deleted tapes leave the feed, with or without the hook', async () => {
  const [a, b] = await feedIds();

  // With the hook (account deletion / cleanup script path).
  const reelA = await Reel.findById(a).lean();
  await Reel.deleteOne({ _id: a });
  await feed.onReelsRemoved([reelA]);
  assert.ok(!(await feedIds()).includes(a));

  // Without it: once the card is gone, the feed notices the reel is missing
  // in Mongo, skips it and drops it from the index.
  await Reel.deleteOne({ _id: b });
  await reelCards.invalidate([b]);
  assert.ok(!(await feedIds()).includes(b));
  assert.deepEqual(
    (await call('GET', '/feed?limit=30')).data.reels.map((r) => r.caption),
    ['older']
  );
});
