// Region Hub: curated spots/seasons + real data in one cached call. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureHubContent } = require('../src/modules/regionHub/hubContent');
const catalog = require('../src/modules/trips/catalogCache');
const Region = require('../src/modules/trips/region.model');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const Reel = require('../src/modules/reels/reel.model');
const User = require('../src/modules/users/user.model');
const { signalFor } = require('../src/modules/regionHub/hub.trending');
const { replaceItems } = require('../src/modules/regionHub/hubNews/newsJob');
const { HubItem } = require('../src/modules/regionHub/hub.models');

let server;
let base;
let region;
const DAY = 86400000;

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;

  region = await Region.create({ name: 'Himachal Pradesh', imageUrl: 'https://x/hp.jpg', subLocations: ['Manali'] });
  await Region.create({ name: 'Draft Land' });
  const user = await User.create({ name: 'Tape Maker', email: `hub${Date.now()}@t.dev`, password: 'hub-test-pass-1' });
  const agency = await Agency.create({ name: 'Peak Co', region: region._id, rating: 4.8, isVerified: true });
  await Agency.create({ name: 'Hidden Pending', region: region._id, owner: user._id, isVerified: false }); // not public
  const soon = new Date(Date.now() + 10 * DAY);
  await Trip.create([
    {
      agency: agency._id,
      name: 'Spiti Circuit',
      pricePerPerson: 18000,
      duration: 7,
      places: ['Kaza'], // linked by place only, no region
      departures: [{ start: soon, end: new Date(+soon + 6 * DAY), seatsLeft: 3 }],
    },
    { agency: agency._id, name: 'Manali Snow', pricePerPerson: 9000, duration: 4, region: region._id },
    { agency: agency._id, name: 'Secret Draft', pricePerPerson: 1, duration: 1, region: region._id, status: 'draft' },
  ]);
  const reel = (location, extra = {}) => ({
    user: user._id,
    location,
    mediaUrl: 'https://x/v.mp4',
    status: 'ready',
    ...extra,
  });
  // insertMany skips the save hook, like the seed: the backfill must fill locationKey.
  await Reel.insertMany([reel('Kaza', { views: 900 }), reel('Kaza'), reel('Old Manali'), reel('Goa beach')]);
  await Reel.create(reel('Kasol', { status: 'processing' })); // not playable

  await ensureHubContent();
  await ensureHubContent(); // idempotent
});
after(async () => {
  server.close();
  await disconnectDB();
});

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, data: await res.json().catch(() => null) };
};

test('hub by key and by id returns curated + real sections', async () => {
  const { status, data } = await get('/regions/himachal-pradesh/hub');
  assert.equal(status, 200);
  assert.equal(data.region.key, 'himachal-pradesh');
  assert.equal(data.region.stateCode, 'HP');
  assert.ok(data.season?.label, 'a season for every month');
  // No live news yet: the seasonal guide fills in (no source link).
  assert.ok(data.happening.length && data.dontMiss.length, 'seasonal guide shows');
  assert.ok(data.happening.every((i) => i.source === null));
  assert.equal(data.trendingSpots[0].key, 'spiti-valley'); // 2 fresh Kaza tapes
  assert.equal(data.trendingSpots[0].rank, 1);

  const tapeLocations = data.tapes.map((t) => t.location).sort();
  assert.deepEqual(tapeLocations, ['Kaza', 'Kaza', 'Old Manali']); // no Goa, no processing
  assert.equal(data.tapes[0].views, 900);
  assert.equal(data.tapes[0].user.email, undefined); // public fields only
  assert.equal(data.stats.tapesThisWeek, 3);

  const names = data.packages.map((p) => p.name);
  assert.ok(names.includes('Spiti Circuit') && names.includes('Manali Snow'));
  assert.ok(!names.includes('Secret Draft'));
  assert.equal(data.packages[0].name, 'Spiti Circuit'); // seat pressure ranks first
  assert.equal(data.packages[0].signal.label, 'Only 3 seats left');

  assert.deepEqual(
    data.agencies.map((a) => a.name),
    ['Peak Co']
  );
  assert.equal(data.agencyCount, 1);
  assert.ok(data.communities.some((c) => c.slug === 'spiti-riders'));

  const byId = await get(`/regions/${region._id}/hub`);
  assert.equal(byId.status, 200);
  assert.equal(byId.data.region.key, 'himachal-pradesh');
});

test('unknown region and bad input are 404/400, never 500', async () => {
  assert.equal((await get('/regions/narnia/hub')).status, 404);
  assert.equal((await get(`/regions/${'a'.repeat(200)}/hub`)).status, 404);
  assert.equal((await get('/regions/himachal-pradesh/sections/secrets')).status, 404);
  assert.equal((await get('/regions/himachal-pradesh/sections/tapes?before=not-a-date')).status, 400);
  assert.equal((await get('/regions/himachal-pradesh/spots/a%2Fb')).status, 404);
  assert.equal((await get('/regions/himachal-pradesh/spots/kedarkantha')).status, 404); // other region's spot
});

test('tapes section pages by cursor without repeats', async () => {
  const first = await get('/regions/himachal-pradesh/sections/tapes?limit=2');
  assert.equal(first.data.items.length, 2);
  assert.ok(first.data.nextCursor);
  const second = await get(
    `/regions/himachal-pradesh/sections/tapes?limit=2&before=${encodeURIComponent(first.data.nextCursor)}`
  );
  assert.equal(second.data.items.length, 1);
  assert.equal(second.data.nextCursor, null);
  const ids = [...first.data.items, ...second.data.items].map((t) => t._id);
  assert.equal(new Set(ids).size, 3);
});

test('packages / agencies / spots sections page by offset', async () => {
  const pk = await get('/regions/himachal-pradesh/sections/packages?limit=1');
  assert.equal(pk.data.total, 2);
  assert.equal(pk.data.nextOffset, 1);
  const spots = await get('/regions/himachal-pradesh/sections/spots?limit=30');
  assert.equal(spots.data.items.length, 6);
  const ag = await get('/regions/himachal-pradesh/sections/agencies?offset=999');
  assert.equal(ag.status, 200); // offset is capped, not an error
});

test('spot page has its own tapes and trips', async () => {
  const { status, data } = await get('/regions/himachal-pradesh/spots/spiti-valley');
  assert.equal(status, 200);
  assert.equal(data.spot.name, 'Spiti Valley');
  assert.equal(data.tapes.length, 2);
  assert.deepEqual(
    data.packages.map((p) => p.name),
    ['Spiti Circuit']
  );
});

test('catalogue changes clear the hub cache', async () => {
  await get('/regions/himachal-pradesh/hub'); // warm
  await Trip.create({
    agency: (await Agency.findOne({ name: 'Peak Co' }))._id,
    name: 'New Kasol',
    pricePerPerson: 5000,
    duration: 3,
    places: ['kasol'],
  });
  await catalog.clear();
  const { data } = await get('/regions/himachal-pradesh/hub');
  assert.equal(data.packageCount, 3);
});

test('signal picks the most urgent line', () => {
  const now = new Date();
  const dep = (x) => ({ departures: [{ start: new Date(+now + DAY), end: new Date(+now + 2 * DAY), ...x }] });
  assert.equal(signalFor(dep({ seatsLeft: 1 }), 9, now).label, 'Only 1 seat left');
  assert.equal(signalFor(dep({ status: 'filling_fast' }), 9, now).label, 'Filling fast');
  assert.equal(signalFor(dep({}), 4, now).label, '4 booked this month');
  assert.equal(signalFor(dep({}), 2, now), null);
});

test('live news items replace the old batch and show with their source', async () => {
  const row = (title, section, extra = {}) => ({
    region: 'himachal-pradesh',
    section,
    kind: section === 'happening' ? 'road' : 'event',
    title,
    meta: 'Lahaul · 4 Dec',
    body: 'Closed for winter.',
    place: '',
    endsAt: new Date(Date.now() + 3 * DAY),
    reportedAt: new Date(),
    sourceUrl: 'https://news.example/kunzum',
    sourceName: 'Example News',
    source: 'news',
    active: true,
    ...extra,
  });
  await HubItem.create({ ...row('Old curated', 'happening'), slug: 'hp-old', source: 'curated', active: false });
  await replaceItems('himachal-pradesh', [row('Old batch', 'happening')]);
  await replaceItems('himachal-pradesh', [row('Kunzum Pass closed', 'happening'), row('Winter Carnival', 'dontMiss')]);
  await catalog.clear();

  const { data } = await get('/regions/himachal-pradesh/hub');
  assert.deepEqual(
    data.happening.map((i) => i.title),
    ['Kunzum Pass closed']
  );
  assert.deepEqual(data.happening[0].source, { url: 'https://news.example/kunzum', name: 'Example News' });
  assert.equal(data.dontMiss[0].title, 'Winter Carnival');
  assert.equal(await HubItem.countDocuments({ source: 'news', title: 'Old batch' }), 0);
  await HubItem.deleteMany({ source: 'news' });
  await catalog.clear();
});

test('every state has a hub; outside live regions trips and operators are held back', async () => {
  const { status, data } = await get('/regions/tamil-nadu/hub');
  assert.equal(status, 200);
  assert.equal(data.region.name, 'Tamil Nadu');
  assert.equal(data.region.stateCode, 'TN');
  assert.equal(data.region.live, false);
  assert.deepEqual(data.packages, []);
  assert.deepEqual(data.agencies, []);
  assert.equal(data.news.status, 'off'); // no API key in tests
  assert.ok(data.happening.length && data.dontMiss.length, 'seasonal guide for every state');

  const ladakh = await get('/regions/ladakh/hub');
  assert.equal(ladakh.status, 200);
  assert.ok(ladakh.data.happening.length, 'Ladakh has happening now');
  const leh = ladakh.data.trendingSpots.find((x) => x.key === 'leh');
  assert.match(leh.imageUrl, /^https:\/\//); // every curated spot has a photo
  assert.ok(leh.imageCredit);
  const withPlace = ladakh.data.happening.find((i) => i.place);
  if (withPlace) assert.match(withPlace.imageUrl, /^https:\/\//); // events reuse their spot's photo
  assert.equal((await get('/regions/atlantis/hub')).status, 404);

  const hp = await get('/regions/himachal-pradesh/hub');
  assert.equal(hp.data.region.live, true);
});

test('directory lists every state with live flags and real tape counts', async () => {
  const { status, data } = await get('/regions/directory');
  assert.equal(status, 200);
  assert.equal(data.states.length, 36);
  const hp = data.states.find((s) => s.code === 'HP');
  assert.equal(hp.live, true);
  assert.equal(hp.tapes, 3); // Kaza x2 + Old Manali (spot places); Goa beach is unmatched
  assert.equal(data.states.find((s) => s.code === 'TN').tapes, 0);
  assert.equal(data.states.filter((s) => s.live).length, 2);
});
