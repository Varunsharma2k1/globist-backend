// "Happening now" item pages, the month labels on cards and the list's kind filter. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureHubContent } = require('../src/modules/regionHub/hubContent');
const { seasonLabel, tagFor, whenLabel } = require('../src/modules/regionHub/hub.when');

let server;
let base;

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  await ensureHubContent();
});
after(async () => {
  server.close();
  await disconnectDB();
});

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, data: await res.json().catch(() => null) };
};

test('months read as one range, across the new year too', () => {
  assert.equal(seasonLabel([12, 1]), 'Dec – Jan');
  assert.equal(seasonLabel([6, 7, 8, 9]), 'Jun – Sep');
  assert.equal(seasonLabel([11, 12, 1, 2, 3, 4, 5]), 'Nov – May');
  assert.equal(seasonLabel([2]), 'Feb');
  assert.equal(seasonLabel([10, 2]), 'Feb, Oct'); // not one run: listed
  assert.equal(seasonLabel([]), 'All year');
});

test('card tags say when instead of "this season"', () => {
  const now = new Date('2026-12-22T06:00:00Z');
  assert.equal(tagFor({ months: [12, 1] }, now), 'DEC – JAN');
  assert.equal(tagFor({ startsAt: new Date('2026-12-25T00:00:00Z') }, now), 'FROM 25 DEC');
  assert.equal(tagFor({ source: 'news', reportedAt: now }, now), 'LIVE · TODAY');
  const dated = { startsAt: new Date('2026-12-25T00:00:00Z'), endsAt: new Date('2027-01-02T00:00:00Z') };
  assert.equal(whenLabel(dated), '25 Dec – 2 Jan');
});

test('an item’s page is only the item, its place and state', async () => {
  const { status, data } = await get('/happening/hp-shimla-carnival');
  assert.equal(status, 200);
  assert.equal(data.item.title, 'Shimla Winter Carnival');
  assert.equal(data.item.kind, 'event');
  assert.equal(data.item.when, 'Dec – Jan');
  assert.equal(data.item.tag, 'DEC – JAN');
  assert.equal(data.item.seasonal, true);
  assert.ok(data.item.body.length > 0);
  assert.deepEqual(data.place, { key: 'shimla', name: 'Shimla' });
  assert.deepEqual(data.region, { key: 'himachal-pradesh', name: 'Himachal Pradesh' });
  assert.deepEqual(Object.keys(data).sort(), ['item', 'place', 'region']); // nothing else
});

test('an item with no spot has no place', async () => {
  const { status, data } = await get('/happening/hp-kullu-dussehra');
  assert.equal(status, 200);
  assert.equal(data.place, null);
  assert.equal(data.region.name, 'Himachal Pradesh');
});

test('unknown or malformed slugs are a 404', async () => {
  assert.equal((await get('/happening/no-such-item')).status, 404);
  assert.equal((await get('/happening/Not%20A%20Slug!')).status, 404);
});

test('the list filters by kind; an unknown kind is a 400', async () => {
  const roads = await get('/happening?kind=road&limit=50');
  assert.equal(roads.status, 200);
  for (const item of roads.data.items) assert.equal(item.kind, 'road');
  assert.equal((await get('/happening?kind=parties')).status, 400);
  const all = await get('/happening?limit=50');
  for (const item of all.data.items) {
    assert.notEqual(item.tag, 'THIS SEASON');
    assert.equal(typeof item.placeKey, 'string');
  }
});
