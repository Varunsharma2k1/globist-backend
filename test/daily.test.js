// "Did you know?" facts. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.ANTHROPIC_API_KEY = ''; // AI job off: the evergreen rotation is served
process.env.ADMIN_API_KEY = 'test-admin-key-0123456789';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureDailyContent } = require('../src/modules/daily/daily.content');
const { contentDay, previousDay } = require('../src/modules/daily/day');
const { parseDaily } = require('../src/modules/daily/ai/dailyParse');

let server;
let base;
before(async () => {
  await connectDB();
  await ensureDailyContent();
  await ensureDailyContent(); // idempotent
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  server.close();
  await disconnectDB();
});

const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const ADMIN = { 'x-admin-key': process.env.ADMIN_API_KEY };

test('content day turns over at 6 AM IST', () => {
  assert.equal(contentDay(new Date('2026-12-15T00:29:00Z')), '2026-12-14'); // 05:59 IST
  assert.equal(contentDay(new Date('2026-12-15T00:30:00Z')), '2026-12-15'); // 06:00 IST
  assert.equal(previousDay('2027-01-01'), '2026-12-31');
});

test('five facts a day from the seeded set', async () => {
  const { status, data } = await call('GET', '/facts/today');
  assert.equal(status, 200);
  assert.equal(data.facts.length, 5);
  assert.equal(new Set(data.facts.map((f) => f.id)).size, 5);
  const f = data.facts[0];
  assert.ok(f.hook && f.title && f.story.length && f.quick[0].label && f.imageKey);
});

test('a fact pinned to today shows first; admin routes need the key', async () => {
  assert.equal((await call('POST', '/facts', { title: 'x' })).status, 401);
  const day = contentDay();
  const made = await call(
    'POST',
    '/facts',
    {
      key: 'pinned-test',
      category: 'Festival',
      hook: 'Pinned hook',
      title: 'Pinned title',
      place: 'Manali',
      where: 'Himachal Pradesh',
      regionKey: 'himachal-pradesh',
      imageKey: 'manali',
      story: ['One', 'Two'],
      quick: [{ label: 'Best time', value: 'Dec' }],
      day,
    },
    null,
    ADMIN
  );
  assert.equal(made.status, 201);
  const { data } = await call('GET', '/facts/today');
  assert.equal(data.facts[0].id, 'pinned-test');
  assert.equal(data.facts.length, 5);
  await call('DELETE', '/facts/pinned-test', null, null, ADMIN);
  assert.notEqual((await call('GET', '/facts/today')).data.facts[0].id, 'pinned-test');
});

test('the old Question of the day routes are gone', async () => {
  assert.equal((await call('GET', '/questions/today')).status, 404);
});

test('admin refresh says the AI job is off without a key', async () => {
  const r = await call('POST', '/daily/admin/refresh', null, null, ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'off');
  assert.equal(r.data.facts.length, 5);
});

test('publish: a set written elsewhere replaces the day, with the same checks', async () => {
  const day = contentDay();
  const fact = (place, extra = {}) => ({
    category: 'Season',
    hook: `${place} hook`,
    title: `${place} in winter`,
    place,
    regionKey: 'himachal-pradesh',
    imageKey: 'manali',
    story: ['a', 'b'],
    quick: [{ label: 'Best time', value: 'Dec' }],
    sourceUrl: `https://src.example/${place}`,
    ...extra,
  });
  const body = {
    day,
    facts: [fact('Sethan'), fact('Jalori'), fact('Shoja'), fact('Bad', { sourceUrl: 'http://x' })],
  };
  assert.equal((await call('POST', '/daily/admin/publish', body)).status, 401);
  const r = await call('POST', '/daily/admin/publish', body, null, ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.data.facts.length, 3);
  assert.equal(r.data.factsRejected, 1);
  const shown = (await call('GET', '/facts/today')).data.facts.map((f) => f.place);
  assert.deepEqual(shown.slice(0, 3), ['Sethan', 'Jalori', 'Shoja']);

  // Re-publishing the same day replaces it (its own titles are not "repeats").
  const again = await call('POST', '/daily/admin/publish', body, null, ADMIN);
  assert.equal(again.data.facts.length, 3);

  const recent = await call('GET', '/daily/admin/recent', null, null, ADMIN);
  assert.ok(recent.data.facts.some((f) => f.place === 'Sethan'));
  assert.equal((await call('POST', '/daily/admin/publish', { ...body, day: '2020-01-01' }, null, ADMIN)).status, 400);
  assert.equal(
    (await call('POST', '/daily/admin/publish', { day, facts: [fact('x', { sourceUrl: '' })] }, null, ADMIN)).status,
    422
  );
});

test('AI answers are validated: unsourced, unknown-region and repeated facts are dropped', () => {
  const regions = [
    { key: 'himachal-pradesh', name: 'Himachal Pradesh' },
    { key: 'uttarakhand', name: 'Uttarakhand' },
  ];
  const good = (place, extra = {}) => ({
    category: 'Season',
    hook: `<b>${place}</b> hook`,
    title: `${place} title`,
    place,
    regionKey: 'uttarakhand',
    imageKey: 'auli',
    story: ['a', 'b', 'c'],
    quick: [{ label: 'Best time', value: 'Jan' }],
    sourceUrl: 'https://src.example/a',
    ...extra,
  });
  const answer = {
    facts: [
      good('Auli'),
      good('Chopta', { imageKey: 'made-up' }),
      good('Mussoorie'),
      good('Goa', { regionKey: 'goa' }),
      good('Lansdowne', { sourceUrl: 'https://not-searched.example' }),
      good('Old', { title: 'Seen before' }),
      good('Auli'), // same place twice
    ],
  };
  const out = parseDaily(`Here: ${JSON.stringify(answer)}`, {
    day: '2026-12-15',
    regions,
    searched: new Set(['https://src.example/a/']),
    avoid: new Set(['seen before']),
  });
  assert.deepEqual(
    out.facts.map((f) => f.place),
    ['Auli', 'Chopta', 'Mussoorie']
  );
  assert.ok(!/[<>]/.test(out.facts[0].hook));
  assert.equal(out.facts[1].imageKey, 'uttarakhand-ridges');
  assert.equal(out.facts[0].where, 'Uttarakhand');
  assert.equal(out.question, undefined, 'no Question of the day any more');

  assert.equal(parseDaily('no json', { day: 'x', regions, searched: new Set(), avoid: new Set() }).facts.length, 0);
});
