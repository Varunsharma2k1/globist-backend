// Reels at scale: counters, the flush, caches, fail-open reads and safe
// retries. Runs on the in-memory fallback; TEST_REDIS_URL=redis://… runs
// the same tests on a real (throwaway!) Redis. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const mongoose = require('mongoose');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const redis = require('../src/infra/redis');
const queue = require('../src/infra/queue');
const storage = require('../src/infra/storage');
const Reel = require('../src/modules/reels/reel.model');
const Like = require('../src/modules/reels/like.model');
const counters = require('../src/modules/reels/counters');
const { requeueStuck } = require('../src/modules/media/transcode.job');

const { cache, remember } = redis;
let server;
let base;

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
      name: 'Scale',
      email: `s${Date.now()}${n++}@t.dev`,
      password: 'scale-tester-1',
    })
  ).data;
const oid = () => new mongoose.Types.ObjectId();
const newReel = (user, extra = {}) =>
  Reel.create({ user, caption: 'x', location: 'Leh', mediaUrl: 'https://x/v.mp4', ...extra });

before(async () => {
  await connectDB();
  if (redis.enabled()) {
    await redis.whenReady();
    await redis.getRedis().flushdb(); // a clean slate (use a throwaway Redis!)
  }
  await Promise.all([Reel.init(), Like.init()]); // unique indexes built before any race
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  server?.close();
  await disconnectDB();
  await Promise.all([queue.close(), redis.close()]);
});

// ── Counters ────────────────────────────────────────────────────────────

test('live counts start from Mongo, never from one field: views survive a like', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const reel = await newReel(owner.user._id, { views: 500, likes: 0 }); // no live hash yet
  const id = String(reel._id);

  assert.equal((await call('PUT', `/reels/${id}/like`, null, fan.token)).data.likes, 1);
  const live = (await counters.read([id])).get(id);
  assert.deepEqual(live, { likes: 1, comments: 0, views: 500 }, 'not views: 0');

  await counters.flush();
  const saved = await Reel.findById(id).lean();
  assert.equal(saved.likes, 1);
  assert.equal(saved.views, 500, 'the flush never saves a lost view count');
});

test('the flush recounts a tape from its rows at most once an hour', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const id = String((await newReel(owner.user._id))._id);
  await call('PUT', `/reels/${id}/like`, null, fan.token);
  await counters.flush(); // first flush: recounted (1 like)

  await counters.bump(id, 'likes', 5); // pretend Redis drifted: shows 6
  await counters.flush(); // recounted moments ago: trusts Redis
  assert.equal((await Reel.findById(id).lean()).likes, 6);

  await counters.recountSoon([id]); // "an hour later"
  await counters.flush();
  assert.equal((await Reel.findById(id).lean()).likes, 1, 'healed from the Like rows');
  assert.equal((await counters.read([id])).get(id).likes, 1, 'live number corrected too');
});

test('a failed flush keeps its tapes for the next one (views are not lost)', async () => {
  const owner = await newUser();
  const id = String((await newReel(owner.user._id))._id);
  await call('POST', '/engagement/batch', { views: [id, id] });

  const real = Reel.bulkWrite;
  Reel.bulkWrite = async () => {
    throw new Error('Mongo down (simulated)');
  };
  try {
    await assert.rejects(counters.flush());
  } finally {
    Reel.bulkWrite = real;
  }
  await counters.flush();
  assert.equal((await Reel.findById(id).lean()).views, 2);
});

test('views: at most 5 per tape per batch, and made-up ids leave nothing behind', async () => {
  const owner = await newUser();
  const id = String((await newReel(owner.user._id))._id);
  const junk = String(oid()); // a valid-looking id with no tape
  const res = await call('POST', '/engagement/batch', { views: [...Array(50).fill(id), junk, 'not-an-id'] });
  assert.equal(res.status, 200);
  assert.equal((await counters.read([id])).get(id).views, 5);

  await counters.flush();
  assert.deepEqual(await cache.keys(`reel:cnt:v1:*${junk}`), [], 'no hash or recount key for a made-up id');
});

// ── Caches ──────────────────────────────────────────────────────────────

test('remember: misses at the same moment run the query once; each caller gets its own copy', async () => {
  const key = `test:stampede:${Date.now()}`;
  let runs = 0;
  const compute = async () => {
    runs += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { items: [1, 2] };
  };
  const [a, b, c] = await Promise.all([
    remember(key, 60, compute),
    remember(key, 60, compute),
    remember(key, 60, compute),
  ]);
  assert.equal(runs, 1);
  a.items.push(3);
  assert.deepEqual(b.items, [1, 2], 'callers never share one object');
  assert.deepEqual(c.items, [1, 2]);
});

test('a counter with a TTL keeps it (rate limits can never pile up in Redis)', async () => {
  const key = `rl:test:${Date.now()}`;
  assert.equal(await cache.incr(key, 1, 30), 1);
  assert.equal(await cache.incr(key, 1, 30), 2);
  if (redis.enabled()) {
    const ttl = await redis.getRedis().ttl(key);
    assert.ok(ttl > 0 && ttl <= 30, `ttl ${ttl}`);
  }
});

// ── Reads that fail open, and the single-tape route ────────────────────

test('the feed still loads, without likedByMe, when the likes lookup fails', async () => {
  const me = await newUser();
  await newReel(me.user._id);
  const real = Like.find;
  Like.find = () => {
    throw new Error('Mongo down (simulated)');
  };
  let res;
  try {
    res = await call('GET', '/feed?limit=5', null, me.token);
  } finally {
    Like.find = real;
  }
  assert.equal(res.status, 200);
  assert.ok(res.data.reels.length > 0);
  assert.ok(res.data.reels.every((r) => r.likedByMe === undefined));
});

test('GET /reels/:id: live counts, and never the private upload key or booking', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const reel = await newReel(owner.user._id, { rawKey: `reels/${owner.user._id}/${Date.now()}.mp4`, booking: oid() });
  const id = String(reel._id);
  await call('PUT', `/reels/${id}/like`, null, fan.token);

  const res = await call('GET', `/reels/${id.toUpperCase()}`);
  assert.equal(res.status, 200);
  assert.equal(res.data._id, id);
  assert.equal(res.data.likes, 1, 'live, before any flush');
  assert.equal(res.data.rawKey, undefined);
  assert.equal(res.data.booking, undefined);
  assert.equal(res.data.user.name, 'Scale');
  assert.equal((await call('GET', `/reels/${oid()}`)).status, 404);
});

test('GET /reels/:id and likes still work with Redis down (read from Mongo)', async () => {
  const owner = await newUser();
  const fan = await newUser();
  const id = String((await newReel(owner.user._id, { likes: 7 }))._id);
  const saved = { getMany: cache.getMany, hashGetMany: cache.hashGetMany, hashIncrExisting: cache.hashIncrExisting };
  const down = async () => {
    throw new Error('Redis down (simulated)');
  };
  Object.assign(cache, { getMany: down, hashGetMany: down, hashIncrExisting: down });
  try {
    const res = await call('GET', `/reels/${id}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.likes, 7, "the reel's Mongo count");
    assert.equal((await call('PUT', `/reels/${id}/like`, null, fan.token)).status, 200);
  } finally {
    Object.assign(cache, saved);
  }
});

// ── Posting is safe to retry ────────────────────────────────────────────

test('POST /media/reels: a retried post of the same upload makes ONE tape, even when copies race', async () => {
  const me = await newUser();
  const key = `reels/${me.user._id}/${'b'.repeat(24)}.mp4`;
  await storage.putObject({ key, body: Buffer.from('fake video'), contentType: 'video/mp4', bucket: 'raw' });
  try {
    const body = { key, caption: 'retry me', location: 'Spiti' };
    const [a, b] = await Promise.all([
      call('POST', '/media/reels', body, me.token),
      call('POST', '/media/reels', body, me.token),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.data._id, b.data._id);

    const again = await call('POST', '/media/reels', body, me.token);
    assert.equal(again.status, 200);
    assert.equal(again.data._id, a.data._id);
    assert.equal(await Reel.countDocuments({ rawKey: key }), 1);
  } finally {
    await fs.promises.rm(storage.localPath('raw', key), { force: true });
  }
});

test('stuck "processing" tapes are queued again, once', async () => {
  const user = oid();
  const old = new Date(Date.now() - 20 * 60 * 1000);
  const stuck = await Reel.create({ user, status: 'processing', rawKey: `reels/${user}/stuck.mp4`, createdAt: old });
  await Reel.create({ user, status: 'processing', rawKey: `reels/${user}/fresh.mp4` }); // just posted: left alone

  if (!redis.enabled()) {
    assert.equal(await requeueStuck(), 0, 'without Redis, jobs run inside the API: nothing to recover');
    return;
  }
  assert.equal(await requeueStuck(), 1);
  assert.equal(await requeueStuck(), 1, 'found again...');
  const { Queue } = require('bullmq');
  const connection = redis.newBullConnection();
  const q = new Queue('transcode', { connection });
  try {
    const job = await q.getJob(`transcode-${stuck._id}`);
    assert.equal(job?.data.reelId, String(stuck._id));
    const waiting = (await q.getJobs(['waiting', 'delayed'])).filter((j) => j.data.reelId === String(stuck._id));
    assert.equal(waiting.length, 1, '...but queued only once');
  } finally {
    await q.close();
    await connection.quit(); // BullMQ doesn't close a connection it was handed
  }
});
