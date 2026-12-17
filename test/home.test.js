// Home: one payload (map stats, happening, tape of the day, your plan). Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureHubContent } = require('../src/modules/regionHub/hubContent');
const { cache } = require('../src/infra/redis');
const Reel = require('../src/modules/reels/reel.model');
const User = require('../src/modules/users/user.model');
const { HubItem } = require('../src/modules/regionHub/hub.models');

let server;
let base;
let hot;
const DAY = 86400000;

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  await ensureHubContent();
  const u = await User.create({ name: 'Meera', email: `home${Date.now()}@t.dev`, password: 'home-test-pass-1' });
  const tape = (extra) => ({ user: u._id, mediaUrl: 'https://x/v.mp4', status: 'ready', location: 'Kaza', ...extra });
  [hot] = await Reel.create([
    tape({ views: 500, likes: 40, caption: 'Spiti in snow', creatorHandle: 'meera.travels' }),
    tape({ views: 50 }),
    tape({ views: 99999, createdAt: new Date(Date.now() - 60 * DAY) }), // too old
    tape({ views: 99999, status: 'processing' }), // not playable
  ]);
});
after(async () => {
  server.close();
  await disconnectDB();
});

const call = async (path, token) => {
  const res = await fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, data: await res.json().catch(() => null), cc: res.headers.get('cache-control') };
};

test('guest home: stats, up to 8 happening (one per state), tape of the day, no plan', async () => {
  const { status, data, cc } = await call('/home');
  assert.equal(status, 200);
  assert.match(cc, /public/);
  assert.equal(typeof data.mapStats.tapes, 'number');
  assert.ok(data.happening.length > 0 && data.happening.length <= 8);
  assert.equal(new Set(data.happening.map((h) => h.regionKey)).size, data.happening.length);
  for (const h of data.happening) assert.ok(h.id && h.title && h.tag && h.state);
  assert.equal(data.tapeOfDay.id, String(hot._id)); // most engaged recent playable tape
  assert.equal(data.tapeOfDay.handle, 'meera.travels');
  assert.equal(data.tapeOfDay.verified, false);
  assert.equal(data.activePlan, null);
});

test('public part is cached; live news jumps the queue after the cache expires', async () => {
  const first = (await call('/home')).data;
  await HubItem.create({
    slug: 'news-test-1',
    region: 'goa',
    section: 'happening',
    kind: 'event',
    title: 'Fresh test news',
    source: 'news',
    sourceUrl: 'https://news.example/x',
    reportedAt: new Date(),
    endsAt: new Date(Date.now() + 2 * DAY),
    active: true,
  });
  assert.deepEqual((await call('/home')).data.happening, first.happening); // still cached
  await cache.del('home:v1:public');
  await cache.del('hub:v1:happening:all');
  const fresh = (await call('/home')).data;
  assert.equal(fresh.happening[0].title, 'Fresh test news');
  assert.equal(fresh.happening[0].tag, 'LIVE · TODAY');
  await HubItem.deleteMany({ slug: 'news-test-1' });
  await cache.del('home:v1:public');
  await cache.del('hub:v1:happening:all');
});

test('signed in: your active plan comes back, never cached across users', async () => {
  const signup = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Asha', email: `hp${Date.now()}@t.dev`, password: 'home-test-pass-2' }),
  }).then((r) => r.json());
  await fetch(`${base}/plans`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${signup.token}` },
    body: JSON.stringify({ title: 'Spiti squad' }),
  });
  const mine = await call('/home', signup.token);
  assert.equal(mine.data.activePlan.title, 'Spiti squad');
  assert.equal(mine.data.activePlan.memberCount, 1);
  assert.match(mine.cc, /private/);
  assert.equal((await call('/home')).data.activePlan, null); // guest after a signed-in call
});

test('happening list pages through everything; bad params are a 400', async () => {
  const p1 = await call('/happening?limit=5');
  assert.equal(p1.status, 200);
  assert.equal(p1.data.items.length, 5);
  const p2 = await call(`/happening?limit=5&cursor=${p1.data.nextCursor}`);
  assert.notEqual(p2.data.items[0].id, p1.data.items[0].id);
  assert.equal((await call('/happening?limit=500')).status, 400);
  assert.equal((await call('/happening?cursor=-1')).status, 400);
});

test('reel by id: playable only, 404 otherwise', async () => {
  const ok = await call(`/reels/${hot._id}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.caption, 'Spiti in snow');
  assert.equal((await call('/reels/000000000000000000000000')).status, 404);
  assert.equal((await call('/reels/not-an-id')).status, 404);
});

test('tape of the day = most likes today (IST); yesterday’s likes don’t count', async () => {
  const Like = require('../src/modules/reels/like.model');
  const { tapeOfDay } = require('../src/modules/home/home.service');
  const u = await User.findOne({ name: 'Meera' });
  const [quiet, old] = await Reel.create([
    { user: u._id, mediaUrl: 'https://x/q.mp4', status: 'ready', views: 1, caption: 'quiet one' },
    { user: u._id, mediaUrl: 'https://x/o.mp4', status: 'ready', views: 1, caption: 'yesterday hit' },
  ]);
  const fans = await User.create(
    [0, 1, 2, 3].map((i) => ({ name: `Fan ${i}`, email: `fan${Date.now()}${i}@t.dev`, password: 'home-test-pass-1' }))
  );
  const now = new Date();
  await Like.create([
    ...fans.slice(0, 2).map((f) => ({ user: f._id, reel: quiet._id })),
    ...fans.map((f) => ({ user: f._id, reel: old._id, createdAt: new Date(now - 2 * DAY) })),
  ]);
  const tape = await tapeOfDay(now);
  assert.equal(tape.id, String(quiet._id));
  assert.equal(tape.likesToday, 2);
});
