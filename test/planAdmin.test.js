// Group admin, WhatsApp-style: roles, settings, join requests, notices. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');

let server;
let base;
before(async () => {
  await connectDB();
  server = app.listen(0);
  base = `http://localhost:${server.address().port}`;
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
const newUser = async (name = `Admin ${n}`) =>
  (
    await call('POST', '/api/auth/signup', {
      name,
      email: `pa${Date.now()}${n++}@t.dev`,
      password: 'admin-test-pass-1',
    })
  ).data;

/** owner + two members in one group. */
async function group() {
  const owner = await newUser('Riya Kapoor');
  const plan = (await call('POST', '/api/plans', { title: 'Spiti gang' }, owner.token)).data;
  const a = await newUser('Aman Verma');
  const b = await newUser('Kiran Rao');
  for (const u of [a, b]) {
    const inv = (await call('POST', `/api/plans/${plan._id}/invites`, null, owner.token)).data;
    await call('POST', '/api/plans/join', { token: inv.token }, u.token);
  }
  return { owner, a, b, id: plan._id, conv: plan.conversation };
}
const getPlan = async (id, token) => (await call('GET', `/api/plans/${id}`, null, token)).data;
const notices = async (conv, token) =>
  (await call('GET', `/api/chat/conversations/${conv}/messages?limit=100`, null, token)).data.messages
    .filter((m) => m.kind === 'system')
    .map((m) => m.text);

test('roles: creator makes an admin; members cannot; creator cannot be dismissed', async () => {
  const { owner, a, b, id, conv } = await group();
  let p = await getPlan(id, owner.token);
  assert.equal(p.myRole, 'owner');
  assert.equal(p.isAdmin, true);
  assert.equal((await getPlan(id, a.token)).isAdmin, false);

  assert.equal((await call('PUT', `/api/plans/${id}/members/${b.user._id}/admin`, null, a.token)).status, 403);
  assert.equal((await call('PUT', `/api/plans/${id}/members/${a.user._id}/admin`, null, owner.token)).status, 200);
  p = await getPlan(id, a.token);
  assert.equal(p.myRole, 'admin');
  assert.equal(p.members.find((m) => m._id === String(a.user._id)).role, 'admin');

  // The new admin can't dismiss or remove the creator.
  assert.equal((await call('DELETE', `/api/plans/${id}/members/${owner.user._id}/admin`, null, a.token)).status, 403);
  assert.equal((await call('DELETE', `/api/plans/${id}/members/${owner.user._id}`, null, a.token)).status, 403);
  // …but can remove a member.
  assert.equal((await call('DELETE', `/api/plans/${id}/members/${b.user._id}`, null, a.token)).status, 200);
  assert.equal((await call('GET', `/api/plans/${id}`, null, b.token)).status, 404);

  // Dismissed: back to member.
  assert.equal((await call('DELETE', `/api/plans/${id}/members/${a.user._id}/admin`, null, owner.token)).status, 200);
  assert.equal((await getPlan(id, a.token)).myRole, 'member');

  const said = await notices(conv, owner.token);
  assert.ok(said.includes('Riya made Aman an admin'), said.join(' | '));
  assert.ok(said.includes('Aman removed Kiran'));
  assert.ok(said.includes('Riya dismissed Aman as admin'));
});

test('only admins can send messages: members are refused, admins are not', async () => {
  const { owner, a, id, conv } = await group();
  assert.equal((await call('PATCH', `/api/plans/${id}/settings`, { sendMessages: 'admins' }, a.token)).status, 403);
  const r = await call('PATCH', `/api/plans/${id}/settings`, { sendMessages: 'admins' }, owner.token);
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.sendMessages, 'admins');
  assert.equal((await call('PATCH', `/api/plans/${id}/settings`, { sendMessages: 'nobody' }, owner.token)).status, 400);

  const send = (token) => call('POST', `/api/chat/conversations/${conv}/messages`, { text: 'hello' }, token);
  assert.equal((await send(a.token)).status, 403);
  assert.equal((await send(owner.token)).status, 201);
  assert.equal((await getPlan(id, a.token)).can.sendMessages, false);
  assert.ok((await notices(conv, a.token)).includes('Riya changed this group so only admins can send messages'));
});

test('edit info and add members can be limited to admins', async () => {
  const { owner, a, id } = await group();
  assert.equal((await call('PATCH', `/api/plans/${id}`, { description: 'Bikes, July' }, a.token)).status, 200);
  await call('PATCH', `/api/plans/${id}/settings`, { editInfo: 'admins', addMembers: 'admins' }, owner.token);
  assert.equal((await call('PATCH', `/api/plans/${id}`, { title: 'Hijacked' }, a.token)).status, 403);
  assert.equal((await call('POST', `/api/plans/${id}/invites`, null, a.token)).status, 403);
  const ok = await call('PATCH', `/api/plans/${id}`, { title: 'Spiti 2026', description: 'Bikes, July' }, owner.token);
  assert.equal(ok.data.title, 'Spiti 2026');
  assert.equal(ok.data.description, 'Bikes, July');
  assert.equal((await call('PATCH', `/api/plans/${id}`, { description: 'x'.repeat(301) }, owner.token)).status, 400);
});

test('admin approval: joiners wait; admins approve or decline', async () => {
  const { owner, a, id } = await group();
  await call('PATCH', `/api/plans/${id}/settings`, { approveMembers: true }, owner.token);
  const inv = (await call('POST', `/api/plans/${id}/invites`, null, owner.token)).data;
  const c = await newUser('Neha Joshi');
  const d = await newUser('Dev Shah');
  const prev = (await call('GET', `/api/plans/invites/${inv.token}`, null, c.token)).data;
  assert.equal(prev.approval, true);
  assert.equal((await call('POST', '/api/plans/join', { token: inv.token }, c.token)).data.pending, true);
  assert.equal((await call('POST', '/api/plans/join', { token: inv.token }, d.token)).data.pending, true);
  assert.equal((await call('GET', `/api/plans/${id}`, null, c.token)).status, 404, 'not in yet');

  const p = await getPlan(id, owner.token);
  assert.deepEqual(p.requests.map((r) => r.name).sort(), ['Dev Shah', 'Neha Joshi']);
  assert.deepEqual((await getPlan(id, a.token)).requests, [], 'members do not see requests');
  assert.equal((await call('POST', `/api/plans/${id}/requests/${c.user._id}/approve`, null, a.token)).status, 403);

  assert.equal((await call('POST', `/api/plans/${id}/requests/${c.user._id}/approve`, null, owner.token)).status, 200);
  assert.equal((await call('DELETE', `/api/plans/${id}/requests/${d.user._id}`, null, owner.token)).status, 200);
  assert.equal((await call('GET', `/api/plans/${id}`, null, c.token)).status, 200);
  assert.equal((await call('GET', `/api/plans/${id}`, null, d.token)).status, 404);
  assert.equal((await getPlan(id, owner.token)).requests.length, 0);
});

test('reset invite link: old links stop working', async () => {
  const { owner, a, id } = await group();
  const inv = (await call('POST', `/api/plans/${id}/invites`, null, owner.token)).data;
  assert.equal((await call('POST', `/api/plans/${id}/invites/reset`, null, a.token)).status, 403);
  assert.equal((await call('POST', `/api/plans/${id}/invites/reset`, null, owner.token)).status, 200);
  const late = await newUser();
  assert.notEqual((await call('POST', '/api/plans/join', { token: inv.token }, late.token)).status, 200);
});

test('admins can delete anyone’s message for everyone; members cannot', async () => {
  const { owner, a, b, conv } = await group();
  const msg = (await call('POST', `/api/chat/conversations/${conv}/messages`, { text: 'spam' }, a.token)).data.message;
  const del = (token) =>
    call('DELETE', `/api/chat/conversations/${conv}/messages/${msg._id}?for=everyone`, null, token);
  assert.equal((await del(b.token)).status, 403);
  assert.equal((await del(owner.token)).status, 200);
  const list = (await call('GET', `/api/chat/conversations/${conv}/messages`, null, b.token)).data.messages;
  const gone = list.find((m) => m._id === msg._id);
  assert.equal(gone.deleted, true);
  assert.equal(String(gone.deletedBy), String(owner.user._id));
  // Notices can't be deleted for everyone.
  const note = list.find((m) => m.kind === 'system');
  assert.equal(
    (await call('DELETE', `/api/chat/conversations/${conv}/messages/${note._id}?for=everyone`, null, owner.token))
      .status,
    400
  );
});

test('the creator can leave: the group passes to an admin', async () => {
  const { owner, a, b, id } = await group();
  await call('PUT', `/api/plans/${id}/members/${b.user._id}/admin`, null, owner.token);
  assert.equal((await call('POST', `/api/plans/${id}/leave`, null, owner.token)).status, 200);
  const p = await getPlan(id, b.token);
  assert.equal(p.myRole, 'owner', 'the admin takes over');
  assert.equal((await getPlan(id, a.token)).myRole, 'member');

  // Alone in a group: can't leave, delete it instead.
  const solo = await newUser();
  const own = (await call('POST', '/api/plans', { title: 'Solo' }, solo.token)).data;
  assert.equal((await call('POST', `/api/plans/${own._id}/leave`, null, solo.token)).status, 400);
});
