// Question of the day + "Did you know?" facts. Run: npm test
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
const User = require('../src/modules/users/user.model');
const { QuestionVote } = require('../src/modules/daily/daily.models');

let server;
let base;
before(async () => {
  await connectDB();
  // The "one vote per account" rule is a unique index: build it before the tests.
  await QuestionVote.syncIndexes();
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
let n = 0;
const newUser = async () =>
  (
    await call('POST', '/auth/signup', {
      name: `Q ${n}`,
      email: `qd${Date.now()}${n++}@t.dev`,
      password: 'daily-test-1',
    })
  ).data;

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

test('votes are stored once per account, counts are live, streak is on the account', async () => {
  const a = await newUser();
  const b = await newUser();
  const guest = await call('GET', '/questions/today');
  assert.equal(guest.status, 200);
  assert.equal(guest.data.options.length, 4);
  assert.equal(guest.data.streak, null);
  const q = guest.data;
  const [o1, o2] = q.options.map((o) => o.id);

  assert.equal((await call('POST', `/questions/${q.id}/vote`, { optionId: o1 })).status, 401);
  assert.equal((await call('POST', `/questions/${q.id}/vote`, { optionId: 'nope' }, a.token)).status, 400);

  const v1 = await call('POST', `/questions/${q.id}/vote`, { optionId: o1 }, a.token);
  assert.equal(v1.status, 200);
  assert.equal(v1.data.myVote, o1);
  assert.equal(v1.data.totalVotes, 1);
  assert.deepEqual(v1.data.streak, { count: 1, votedToday: true });

  const again = await call('POST', `/questions/${q.id}/vote`, { optionId: o2 }, a.token);
  assert.equal(again.data.myVote, o1, 'first vote stands');
  assert.equal(again.data.totalVotes, 1);
  assert.equal(again.data.streak.count, 1);

  const v2 = await call('POST', `/questions/${q.id}/vote`, { optionId: o2 }, b.token);
  assert.equal(v2.data.totalVotes, 2);
  assert.equal(v2.data.options.find((o) => o.id === o2).votes, 1);

  const seen = await call('GET', '/questions/today', null, a.token);
  assert.equal(seen.data.myVote, o1);
  assert.equal(seen.data.totalVotes, 2);
});

test('a streak carries on from yesterday and resets after a gap', async () => {
  const day = contentDay();
  const q = (await call('GET', '/questions/today')).data;
  const c = await newUser();
  await User.updateOne({ email: c.user.email }, { $set: { qotdStreak: { count: 6, lastDay: previousDay(day) } } });
  const r = await call('POST', `/questions/${q.id}/vote`, { optionId: q.options[0].id }, c.token);
  assert.deepEqual(r.data.streak, { count: 7, votedToday: true });

  const d = await newUser();
  await User.updateOne(
    { email: d.user.email },
    { $set: { qotdStreak: { count: 9, lastDay: previousDay(previousDay(day)) } } }
  );
  assert.deepEqual((await call('GET', '/questions/today', null, d.token)).data.streak, { count: 0, votedToday: false });
  const r2 = await call('POST', `/questions/${q.id}/vote`, { optionId: q.options[0].id }, d.token);
  assert.equal(r2.data.streak.count, 1);
});

test('a question pinned to today replaces the rotation; old ids are closed', async () => {
  const earlier = (await call('GET', '/questions/today')).data;
  const made = await call(
    'POST',
    '/questions',
    {
      key: 'pinned-q',
      question: 'Snow or sun?',
      options: [{ name: 'Auli' }, { name: 'Rishikesh' }],
      day: contentDay(),
    },
    null,
    ADMIN
  );
  assert.equal(made.status, 201);
  const now = (await call('GET', '/questions/today')).data;
  assert.equal(now.question, 'Snow or sun?');
  assert.deepEqual(
    now.options.map((o) => o.id),
    ['auli', 'rishikesh']
  );
  const u = await newUser();
  const stale = await call('POST', `/questions/${earlier.id}/vote`, { optionId: earlier.options[0].id }, u.token);
  assert.equal(stale.status, 409);
  await call('DELETE', '/questions/pinned-q', null, null, ADMIN);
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
    question: {
      question: 'Snow trek or cafe hop?',
      options: ['Kasol', 'Tosh', 'Jibhi', 'Manali'].map((name) => ({ name, regionKey: 'himachal-pradesh' })),
    },
  };
  assert.equal((await call('POST', '/daily/admin/publish', body)).status, 401);
  const r = await call('POST', '/daily/admin/publish', body, null, ADMIN);
  assert.equal(r.status, 200);
  assert.equal(r.data.facts.length, 3);
  assert.equal(r.data.factsRejected, 1);
  const shown = (await call('GET', '/facts/today')).data.facts.map((f) => f.place);
  assert.deepEqual(shown.slice(0, 3), ['Sethan', 'Jalori', 'Shoja']);
  assert.equal((await call('GET', '/questions/today')).data.question, 'Snow trek or cafe hop?');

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
    question: {
      question: 'Where for New Year',
      options: [
        { name: 'Kasol', regionKey: 'himachal-pradesh', imageKey: 'kasol' },
        { name: 'Rishikesh', regionKey: 'uttarakhand' },
        { name: 'Manali', regionKey: 'himachal-pradesh' },
        { name: 'Tosh', regionKey: 'himachal-pradesh' },
      ],
    },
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
  assert.equal(out.question.question, 'Where for New Year?');
  assert.equal(out.question.options.length, 4);
  assert.equal(out.question.options[1].imageKey, 'uttarakhand-ridges');

  assert.equal(parseDaily('no json', { day: 'x', regions, searched: new Set(), avoid: new Set() }).facts.length, 0);
});
