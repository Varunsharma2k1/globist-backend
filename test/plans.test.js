// Group trip plans: members, shortlist, votes, invites, chat. Run: npm test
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
const { PlanInvite, LIMITS } = require('../src/modules/plans/plan.models');
const Notification = require('../src/modules/notifications/notification.model');

/** Polls `check` until it returns something truthy (or ~2 s pass). */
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
let trip;
let draft;

before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
  const agency = await Agency.create({ name: 'Plan Co', rating: 4.5 });
  [trip, draft] = await Trip.create([
    { agency: agency._id, name: 'Kasol Weekend', pricePerPerson: 6000, duration: 3 },
    { agency: agency._id, name: 'Draft Trip', pricePerPerson: 1, duration: 1, status: 'draft' },
  ]);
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
  return { status: res.status, data: await res.json().catch(() => null), text: res.headers.get('content-type') };
};
let n = 0;
const newUser = async () =>
  (
    await call('POST', '/api/auth/signup', {
      name: `Planner ${n}`,
      email: `pl${Date.now()}${n++}@t.dev`,
      password: 'plans-test-pass-1',
    })
  ).data;

test('full flow: create, invite, join, shortlist, vote, chat, decide', async () => {
  const a = await newUser();
  const b = await newUser();
  const stranger = await newUser();

  assert.equal((await call('POST', '/api/plans', { title: 'x' })).status, 401);
  assert.equal((await call('POST', '/api/plans', { title: '  ' }, a.token)).status, 400);
  const created = await call(
    'POST',
    '/api/plans',
    { title: 'Kasol with the gang', tripId: String(trip._id), prefs: { people: 4, vibes: ['chill', '$bad'] } },
    a.token,
    { 'idempotency-key': 'create-1' }
  );
  assert.equal(created.status, 201);
  const plan = created.data;
  assert.equal(plan.isOwner, true);
  assert.deepEqual(plan.prefs.vibes, ['chill']); // junk dropped
  assert.equal(plan.items.length, 1);
  const replay = await call('POST', '/api/plans', { title: 'Kasol with the gang' }, a.token, {
    'idempotency-key': 'create-1',
  });
  assert.equal(replay.data._id, plan._id, 'retry returns the same plan');

  // Strangers can't see it (404, not 403).
  assert.equal((await call('GET', `/api/plans/${plan._id}`, null, stranger.token)).status, 404);

  const inv = await call('POST', `/api/plans/${plan._id}/invites`, null, a.token);
  assert.equal(inv.status, 200);
  assert.match(inv.data.appUrl, /^triptape:\/\/plans\/join\//);
  const stored = await PlanInvite.findOne({ plan: plan._id }).lean();
  assert.notEqual(stored.tokenHash, inv.data.token, 'only the hash is stored');

  const prev = await call('GET', `/api/plans/invites/${inv.data.token}`);
  assert.equal(prev.data.title, 'Kasol with the gang');
  assert.equal(prev.data.members, undefined);
  assert.equal((await call('GET', '/api/plans/invites/not-a-token')).status, 404);

  const page = await fetch(`${base}/j/${inv.data.token}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);

  assert.equal((await call('POST', '/api/plans/join', { token: inv.data.token }, b.token)).data.joined, true);
  assert.equal((await call('POST', '/api/plans/join', { token: inv.data.token }, b.token)).data.joined, false);
  // Notifications are saved fire-and-forget, so give it a moment instead of expecting it instantly.
  assert.ok(
    await eventually(() => Notification.exists({ user: a.user._id, type: 'plan_joined' })),
    'owner told someone joined'
  );

  // Shortlist + votes.
  assert.equal(
    (await call('POST', `/api/plans/${plan._id}/items`, { tripId: String(draft._id) }, b.token)).status,
    404
  );
  const again = await call('POST', `/api/plans/${plan._id}/items`, { tripId: String(trip._id) }, b.token);
  assert.equal(again.status, 200); // already shortlisted
  const itemId = plan.items[0]._id;
  const v1 = await call('PUT', `/api/plans/${plan._id}/items/${itemId}/vote`, null, b.token);
  const v2 = await call('PUT', `/api/plans/${plan._id}/items/${itemId}/vote`, null, b.token);
  assert.equal(v1.data.voteCount, 2);
  assert.equal(v2.data.voteCount, 2, 'double tap counts once');
  assert.equal((await call('PUT', `/api/plans/${plan._id}/items/${itemId}/vote`, null, stranger.token)).status, 404);

  // Group chat: both members can talk, the stranger can't.
  const conv = plan.conversation;
  assert.equal(
    (await call('POST', `/api/chat/conversations/${conv}/messages`, { text: 'Jan works?' }, b.token)).status,
    201
  );
  assert.equal(
    (await call('POST', `/api/chat/conversations/${conv}/messages`, { text: 'hi' }, stranger.token)).status,
    404
  );
  const inbox = await call('GET', '/api/chat/conversations', null, a.token);
  const group = inbox.data.conversations.find((c) => c.kind === 'group');
  assert.equal(group.other.name, 'Kasol with the gang');
  assert.equal(group.unread, 1);

  // Only the owner decides.
  assert.equal((await call('POST', `/api/plans/${plan._id}/decide`, { itemId }, b.token)).status, 403);
  assert.equal((await call('POST', `/api/plans/${plan._id}/decide`, { itemId }, a.token)).status, 200);
  const decidedPlan = await call('GET', `/api/plans/${plan._id}`, null, b.token);
  assert.equal(decidedPlan.data.status, 'decided');

  // Owner removes b: b loses the plan and the chat.
  assert.equal(
    (await call('DELETE', `/api/plans/${plan._id}/members/${decidedPlan.data.members[1]._id}`, null, a.token)).status,
    200
  );
  assert.equal((await call('GET', `/api/plans/${plan._id}`, null, b.token)).status, 404);
  assert.equal(
    (await call('POST', `/api/chat/conversations/${conv}/messages`, { text: 'still here?' }, b.token)).status,
    404
  );

  // Archive kills invites.
  assert.equal((await call('DELETE', `/api/plans/${plan._id}`, null, a.token)).status, 200);
  assert.equal((await call('POST', '/api/plans/join', { token: inv.data.token }, stranger.token)).status, 404);
});

test('limits: open plans per owner and members per plan', async () => {
  const owner = await newUser();
  let last;
  for (let i = 0; i < LIMITS.openPlansPerOwner; i++) {
    last = await call('POST', '/api/plans', { title: `Plan ${i}` }, owner.token);
    assert.equal(last.status, 201);
  }
  assert.equal((await call('POST', '/api/plans', { title: 'One too many' }, owner.token)).status, 409);

  const inv = await call('POST', `/api/plans/${last.data._id}/invites`, null, owner.token);
  const joins = [];
  for (let i = 0; i < LIMITS.members; i++) joins.push(newUser());
  const people = await Promise.all(joins);
  const results = await Promise.all(
    people.map((p) => call('POST', '/api/plans/join', { token: inv.data.token }, p.token))
  );
  const ok = results.filter((r) => r.status === 200).length;
  assert.equal(ok, LIMITS.members - 1, 'owner + 11 joiners, the rest bounce even when racing');
  assert.ok(results.some((r) => r.status === 409));
});

test('expired invites are refused', async () => {
  const owner = await newUser();
  const p = await call('POST', '/api/plans', { title: 'Old link' }, owner.token);
  const inv = await call('POST', `/api/plans/${p.data._id}/invites`, null, owner.token);
  await PlanInvite.updateMany({ plan: p.data._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const joiner = await newUser();
  assert.equal((await call('POST', '/api/plans/join', { token: inv.data.token }, joiner.token)).status, 410);
});
