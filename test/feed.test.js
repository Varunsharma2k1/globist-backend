// Feed paging: exact cursor order, limit cap, only playable tapes, likedByMe.
// Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const mongoose = require('mongoose');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
// In-memory fallback by default; TEST_REDIS_URL=redis://… runs the same tests on real Redis.
process.env.REDIS_URL = process.env.TEST_REDIS_URL || '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
// A tiny feed index (3 reels), so paging crosses from the Redis index to
// Mongo part-way through, and both must agree on the order.
process.env.FEED_INDEX_SIZE = '3';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const redis = require('../src/infra/redis');
const queue = require('../src/infra/queue');
const Reel = require('../src/modules/reels/reel.model');
const { parseCursor, clampLimit } = require('../src/modules/feed/feed.service');

let server;
let base;
let token;
let userId;
const ids = []; // the 7 playable reels, newest first

const call = async (path, tok) => {
  const res = await fetch(base + path, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
  return { status: res.status, data: await res.json().catch(() => null) };
};

before(async () => {
  await connectDB();
  if (redis.enabled()) {
    await redis.whenReady();
    await redis.getRedis().flushdb(); // a clean slate (use a throwaway Redis!)
  }
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;

  const res = await fetch(base + '/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'F', email: `feed${Date.now()}@t.dev`, password: 'feed-tester-1' }),
  });
  const signup = await res.json();
  token = signup.token;
  userId = signup.user._id;

  // 7 playable reels. Five share ONE timestamp, which is what used to break
  // paging (a createdAt-only cursor skips or repeats reels that tie).
  const sameMs = new Date('2026-01-01T00:00:00.000Z');
  const times = [new Date('2026-01-02T00:00:00.000Z'), sameMs, sameMs, sameMs, sameMs, sameMs, new Date('2025-12-31')];
  const docs = times.map((createdAt) => ({
    _id: new mongoose.Types.ObjectId(),
    user: new mongoose.Types.ObjectId(),
    mediaUrl: '/uploads/x.mp4',
    status: 'ready',
    likes: 0,
    createdAt,
    updatedAt: createdAt,
  }));
  // Plus two that must never show up: still processing, and ready without a video.
  docs.push({
    _id: new mongoose.Types.ObjectId(),
    user: userId,
    status: 'processing',
    createdAt: new Date('2026-02-01'),
  });
  docs.push({
    _id: new mongoose.Types.ObjectId(),
    user: userId,
    status: 'ready',
    mediaUrl: '',
    createdAt: new Date('2026-02-01'),
  });
  // Raw insert so our createdAt values are kept exactly.
  await Reel.collection.insertMany(docs);

  // Expected order: newest first, and _id descending among the ties.
  const playable = docs.slice(0, 7);
  playable.sort((a, b) => b.createdAt - a.createdAt || (String(b._id) < String(a._id) ? -1 : 1));
  ids.push(...playable.map((d) => String(d._id)));
});

after(async () => {
  server?.close();
  await disconnectDB();
  await Promise.all([queue.close(), redis.close()]);
});

test('paging with a cursor visits every playable reel exactly once, in order', async () => {
  const seen = [];
  let cursor = '';
  for (let i = 0; i < 10; i++) {
    const { data } = await call(`/feed?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    seen.push(...data.reels.map((r) => String(r._id)));
    if (!data.hasMore) break;
    cursor = data.nextCursor;
  }
  assert.deepEqual(seen, ids, 'no reel skipped or repeated, even when five share a timestamp');
});

test('GET /api/reels serves the same page as /api/feed', async () => {
  const a = (await call('/feed?limit=3')).data;
  const b = (await call('/reels?limit=3')).data;
  assert.deepEqual(
    b.reels.map((r) => r._id),
    a.reels.map((r) => r._id)
  );
  assert.equal(b.nextCursor, a.nextCursor);
});

test('limit is capped and private fields are not sent', async () => {
  const { data } = await call('/reels?limit=100000');
  assert.equal(data.reels.length, 7); // all there is, and never more than 30
  assert.equal(clampLimit('100000'), 30);
  assert.equal(clampLimit('abc'), 10);
  assert.ok(data.reels.every((r) => r.rawKey === undefined && r.booking === undefined));
});

test('likedByMe is set per reel for a signed-in user only', async () => {
  const like = await fetch(`${base}/reels/${ids[0]}/like`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(like.status, 200);

  const mine = (await call('/feed?limit=4', token)).data;
  assert.equal(mine.reels[0].likedByMe, true);
  assert.equal(mine.reels[1].likedByMe, false);

  const guest = (await call('/feed?limit=4')).data;
  assert.equal(guest.reels[0].likedByMe, undefined);
});

test('old-style and junk cursors do not crash', async () => {
  // Older app builds send a bare ISO date.
  const old = (await call(`/reels?limit=5&cursor=${encodeURIComponent('2026-01-01T12:00:00.000Z')}`)).data;
  assert.equal(old.reels.length, 5); // the 5 tied reels + the 2025 one, capped at 5
  // Junk falls back to the first page instead of a 500.
  assert.equal((await call('/feed?cursor=not-a-date')).status, 200);
  assert.equal(parseCursor('2026-01-01T00:00:00.000Z_nothex'), null);
  // A bad agency id returns an empty page instead of a cast error.
  const bad = (await call('/reels?agency=zzz')).data;
  assert.deepEqual(bad.reels, []);
});

test('trending lists playable reels only', async () => {
  const { data } = await call('/reels/trending');
  assert.ok(data.length > 0 && data.length <= 6);
  assert.ok(data.every((r) => r.mediaUrl && r.status !== 'processing'));
});
