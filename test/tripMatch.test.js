// Plan-a-trip matching. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Region = require('../src/modules/trips/region.model');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const { scoreTrip } = require('../src/modules/tripMatch/match.score');
const { parseMatchQuery } = require('../src/modules/tripMatch/match.validate');

const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const now = new Date();
const inDays = (n) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + n * DAY);
let server;
let base;

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  const hp = await Region.create({ name: 'Himachal Pradesh', key: 'himachal-pradesh' });
  const uk = await Region.create({ name: 'Uttarakhand', key: 'uttarakhand' });
  const agency = await Agency.create({ name: 'Snow Co', region: hp._id, rating: 4.6, isVerified: true });
  const dep = (start, extra = {}) => ({ start: inDays(start), end: inDays(start + 4), ...extra });
  await Trip.create([
    {
      agency: agency._id,
      region: hp._id,
      name: 'Snow Trek',
      pricePerPerson: 12000,
      duration: 5,
      tags: ['Trekking', 'Snow'],
      departures: [dep(20)],
    },
    {
      agency: agency._id,
      region: hp._id,
      name: 'Pricey Snow',
      pricePerPerson: 16500,
      duration: 5,
      tags: ['Snow'],
      departures: [dep(20)],
    },
    {
      agency: agency._id,
      region: hp._id,
      name: 'Later Trek',
      pricePerPerson: 9000,
      duration: 5,
      tags: ['Trekking'],
      departures: [dep(38)],
    },
    {
      agency: agency._id,
      region: hp._id,
      name: 'Full Up',
      pricePerPerson: 8000,
      duration: 5,
      departures: [dep(20, { seatsLeft: 1 })],
    },
    {
      agency: agency._id,
      region: hp._id,
      name: 'Hidden',
      pricePerPerson: 5000,
      duration: 5,
      status: 'draft',
      departures: [dep(20)],
    },
    {
      agency: agency._id,
      region: uk._id,
      name: 'Other Region',
      pricePerPerson: 7000,
      duration: 5,
      departures: [dep(20)],
    },
  ]);
});
after(async () => {
  server.close();
  await disconnectDB();
});

const get = async (qs) => {
  const res = await fetch(`${base}/trips/match?${new URLSearchParams(qs)}`);
  return { status: res.status, data: await res.json().catch(() => null) };
};

test('exact matches first, closest options explain the gap', async () => {
  const { status, data } = await get({
    region: 'himachal-pradesh',
    from: iso(inDays(15)),
    to: iso(inDays(30)),
    people: 2,
    budgetMax: 15000,
    vibes: 'snow,trek',
  });
  assert.equal(status, 200);
  assert.equal(data.region.key, 'himachal-pradesh');
  assert.deepEqual(
    data.matches.map((t) => t.name),
    ['Snow Trek']
  );
  assert.equal(data.matches[0].match.score > 80, true);
  const closest = Object.fromEntries(data.closest.map((t) => [t.name, t.match.gaps]));
  assert.ok(closest['Pricey Snow'][0].includes('over budget'));
  assert.ok(closest['Later Trek'][0].startsWith('Starts 8 days after'));
  const all = [...data.matches, ...data.closest].map((t) => t.name);
  assert.ok(!all.includes('Hidden'), 'drafts never match');
  assert.ok(!all.includes('Other Region'));
  assert.ok(!all.includes('Full Up'), 'not enough seats for 2');
  assert.ok(data.note);
});

test('no region searches everywhere; repeated query is served the same', async () => {
  const q = { from: iso(inDays(15)), to: iso(inDays(30)), people: 1 };
  const a = await get(q);
  const b = await get(q);
  assert.equal(a.status, 200);
  assert.ok(a.data.matches.some((t) => t.name === 'Other Region'));
  assert.deepEqual(
    a.data.matches.map((t) => t._id),
    b.data.matches.map((t) => t._id)
  );
});

test('bad input is a 400, unknown region a 404', async () => {
  assert.equal((await get({ from: '2026-13-40' })).status, 400);
  assert.equal((await get({ from: iso(inDays(10)), to: iso(inDays(5)) })).status, 400);
  assert.equal((await get({ to: iso(inDays(200)) })).status, 400);
  assert.equal((await get({ people: 99 })).status, 400);
  assert.equal((await get({ vibes: 'party,$where' })).status, 400);
  assert.equal((await get({ region: 'narnia' })).status, 404);
});

test('score: date window, budget slack and group size', () => {
  const p = parseMatchQuery({ from: iso(inDays(1)), to: iso(inDays(10)), people: 4, budgetMax: '10000' });
  const t = {
    pricePerPerson: 9000,
    groupSize: { max: 3 },
    departures: [{ start: inDays(5), end: inDays(8) }],
    agency: {},
  };
  const s = scoreTrip(t, p);
  assert.equal(s.exact, false);
  assert.deepEqual(s.gaps, ['Max group is 3']);
  assert.equal(scoreTrip({ ...t, groupSize: { max: 10 } }, p).exact, true);
});
