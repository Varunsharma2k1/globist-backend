// My plans inbox + plan votes: stages, members-only, vote flow, cache clearing. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');
const { PlanPoll } = require('../src/modules/plans/plan.models');
const { stageOf } = require('../src/modules/plans/plans.inbox');
const { percents } = require('../src/modules/plans/plans.polls');

async function eventually(check, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result || Date.now() > end) return result;
    await new Promise((r) => setTimeout(r, 25));
  }
}

let server;
let base;
let trips;
before(async () => {
  await connectDB();
  // "One open vote per plan" is a unique index: build it before the tests.
  await PlanPoll.syncIndexes();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  const agency = await Agency.create({ name: 'Inbox Co', rating: 4.5 });
  trips = await Trip.create([
    { agency: agency._id, name: 'Manali Loop', pricePerPerson: 7000, duration: 4, photos: ['https://x.dev/m.jpg'] },
    { agency: agency._id, name: 'Rishikesh Rafting', pricePerPerson: 4000, duration: 2 },
  ]);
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
      name: `Crew Mate${n}`,
      email: `ib${Date.now()}${n++}@t.dev`,
      password: 'inbox-test-pass-1',
    })
  ).data;

test('stage rules and percentages', () => {
  assert.equal(stageOf({ itemCount: 0 }), 'idea');
  assert.equal(stageOf({ itemCount: 2 }), 'places');
  assert.equal(stageOf({ itemCount: 2, poll: 'x' }), 'vote');
  assert.equal(stageOf({ decided: { trip: 'x' } }, false), 'book');
  assert.equal(stageOf({ decided: { trip: 'x' } }, true), 'go');
  assert.equal(stageOf({ decided: { trip: 'x' }, prefs: { from: '2000-01-01' } }, false), 'go');
  assert.deepEqual(percents([1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(percents([0, 0]), [0, 0]);
});

test('inbox: solo nudge, stages, live vote, unread, members only', async () => {
  const a = await newUser();
  const b = await newUser();
  const stranger = await newUser();
  assert.equal((await call('GET', '/plans/mine')).status, 401);

  const plan = (await call('POST', '/plans', { title: 'Hills crew', tripId: String(trips[0]._id) }, a.token)).data;
  let inbox = (await call('GET', '/plans/mine', null, a.token)).data;
  assert.equal(inbox.soloPlanId, plan._id);
  assert.equal(inbox.plans[0].stage, 'places');
  assert.equal(inbox.plans[0].coverUrl, 'https://x.dev/m.jpg');

  const inv = (await call('POST', `/plans/${plan._id}/invites`, null, a.token)).data;
  await call('POST', '/plans/join', { token: inv.token }, b.token);
  const second = (await call('POST', `/plans/${plan._id}/items`, { tripId: String(trips[1]._id) }, b.token)).data;
  const itemIds = [plan.items[0]._id, second.item._id];

  // Only the owner starts a vote; needs 2-4 shortlisted trips.
  assert.equal((await call('POST', `/plans/${plan._id}/polls`, { itemIds }, b.token)).status, 403);
  assert.equal((await call('POST', `/plans/${plan._id}/polls`, { itemIds: [itemIds[0]] }, a.token)).status, 400);
  const poll = (await call('POST', `/plans/${plan._id}/polls`, { itemIds }, a.token)).data;
  assert.equal(poll.options.length, 2);
  assert.equal(poll.options[0].pct, null, 'no percentages before you vote');
  assert.equal((await call('POST', `/plans/${plan._id}/polls`, { itemIds }, a.token)).status, 409, 'one open vote');

  // b sees the live vote (cache was cleared by the change) and a message preview.
  await call('POST', `/chat/conversations/${plan.conversation}/messages`, { text: 'Manali pls' }, a.token);
  inbox = await eventually(async () => {
    const d = (await call('GET', '/plans/mine', null, b.token)).data;
    return d.livePoll && d.plans[0].unread === 1 ? d : null;
  });
  assert.ok(inbox, 'b inbox shows the vote and unread');
  assert.equal(inbox.livePoll.pollId, poll.id);
  assert.equal(inbox.plans[0].stage, 'vote');
  assert.deepEqual(
    { s: inbox.plans[0].lastMessage.senderName, me: inbox.plans[0].lastMessage.isMe },
    { s: 'Crew', me: false }
  );
  assert.equal(inbox.unreadTotal, 1);
  assert.equal(inbox.soloPlanId, null);

  // Strangers can't vote or see it.
  const opt = poll.options[1].id;
  assert.equal(
    (await call('POST', `/plans/${plan._id}/polls/${poll.id}/vote`, { optionId: opt }, stranger.token)).status,
    404
  );
  assert.equal((await call('GET', '/plans/mine', null, stranger.token)).data.plans.length, 0);
  assert.equal(
    (await call('POST', `/plans/${plan._id}/polls/${poll.id}/vote`, { optionId: 'nope' }, b.token)).status,
    400
  );

  const v1 = (await call('POST', `/plans/${plan._id}/polls/${poll.id}/vote`, { optionId: opt }, b.token)).data;
  assert.equal(v1.myVote, opt);
  assert.deepEqual(
    v1.options.map((o) => o.pct),
    [0, 100]
  );
  // Everyone voted -> closes, winner becomes the decided trip -> Book.
  await call('POST', `/plans/${plan._id}/polls/${poll.id}/vote`, { optionId: opt }, a.token);
  const closed = await PlanPoll.findById(poll.id).lean();
  assert.equal(closed.status, 'closed');
  assert.equal(String(closed.winner), opt);
  inbox = await eventually(async () => {
    const d = (await call('GET', '/plans/mine', null, a.token)).data;
    return d.plans[0].stage === 'book' ? d : null;
  });
  assert.ok(inbox, 'decided by the vote');
  assert.equal(inbox.livePoll, null);
  assert.equal(
    (await call('POST', `/plans/${plan._id}/polls/${poll.id}/vote`, { optionId: opt }, b.token)).status,
    409,
    'closed votes refuse'
  );
});

test('inbox pages with a cursor', async () => {
  const a = await newUser();
  for (let i = 0; i < 3; i++) await call('POST', '/plans', { title: `Plan ${i}` }, a.token);
  const p1 = (await call('GET', '/plans/mine?limit=2', null, a.token)).data;
  assert.equal(p1.plans.length, 2);
  assert.ok(p1.nextCursor);
  const p2 = (await call('GET', `/plans/mine?limit=2&cursor=${p1.nextCursor}`, null, a.token)).data;
  assert.equal(p2.plans.length, 1);
  assert.equal(p2.nextCursor, null);
  assert.equal(p2.plans[0].stage, 'idea');
});
