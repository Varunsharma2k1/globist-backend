// Usernames: unique, reserved names, suggestions, given at sign-up. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const User = require('../src/modules/users/user.model');
const usernames = require('../src/modules/users/usernames');

let server;
let base;
before(async () => {
  await connectDB();
  await User.syncIndexes(); // the unique username index
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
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
const signup = async (name) => {
  const { data } = await call('POST', '/auth/signup', {
    name,
    email: `n${Date.now()}${n++}@test.dev`,
    password: 'correct-horse-1',
  });
  return { token: data.token, user: data.user };
};

test('rules: format and reserved names', () => {
  assert.equal(usernames.problem('riya.travels'), null);
  assert.equal(usernames.problem('ab'), usernames.RULES);
  assert.equal(usernames.problem('.riya'), usernames.RULES);
  assert.equal(usernames.problem('ri..ya'), usernames.RULES);
  assert.equal(usernames.problem('Riya'), usernames.RULES, 'already lowercased by clean()');
  assert.ok(usernames.problem('admin'));
  assert.ok(usernames.problem('triptape.help'));
  assert.ok(usernames.problem('support_team'));
  assert.equal(usernames.fromName('Riyá Kapoor!'), 'riya.kapoor');
  assert.equal(usernames.fromName('TripTape Official'), 'official');
  assert.equal(usernames.fromName('A'), 'traveller');
});

test('every new account gets its own username from its name', async () => {
  const a = await signup('Meera Shah');
  const b = await signup('Meera Shah');
  const [ua, ub] = await Promise.all([User.findById(a.user._id || a.user.id), User.findById(b.user._id || b.user.id)]);
  assert.ok(ua.username.startsWith('meera.shah'));
  assert.ok(ub.username.startsWith('meera.shah'));
  assert.notEqual(ua.username, ub.username);
});

test('taken and reserved names are refused, with free suggestions', async () => {
  const a = await signup('Kabir Rao');
  const b = await signup('Someone Else');
  const mine = (await User.findById(a.user._id || a.user.id)).username;

  // Your own name counts as free.
  assert.equal((await call('GET', `/users/username-available?u=${mine}`, null, a.token)).data.available, true);

  // Someone else's: taken, case-blind, with 3 free suggestions.
  const r = await call('GET', `/users/username-available?u=${mine.toUpperCase()}`, null, b.token);
  assert.equal(r.data.available, false);
  assert.equal(r.data.suggestions.length, 3);
  for (const s of r.data.suggestions) {
    assert.equal(usernames.problem(s), null);
    assert.equal(await User.exists({ username: s }), null, `${s} is free`);
  }

  // Saving it anyway: 409.
  const save = await call('PUT', '/users/profile', { username: `@${mine.toUpperCase()}` }, b.token);
  assert.equal(save.status, 409);
  assert.equal(save.data.code, 'USERNAME_TAKEN');

  // Reserved: refused on check and save.
  assert.equal((await call('GET', '/users/username-available?u=triptape', null, b.token)).data.available, false);
  assert.equal((await call('PUT', '/users/profile', { username: 'admin' }, b.token)).status, 400);
  // Can't be emptied either.
  assert.equal((await call('PUT', '/users/profile', { username: '' }, b.token)).status, 400);

  // A free one saves.
  const ok = await call('PUT', '/users/profile', { username: r.data.suggestions[0] }, b.token);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.username, r.data.suggestions[0]);
});

test('same name at the same moment: one wins, the other gets 409 (not a crash)', async () => {
  const a = await signup('Race One');
  const b = await signup('Race Two');
  const name = `race.${Date.now()}`;
  const [x, y] = await Promise.all([
    call('PUT', '/users/profile', { username: name }, a.token),
    call('PUT', '/users/profile', { username: name }, b.token),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal(await User.countDocuments({ username: name }), 1);
});

test('older accounts without a username get one when their profile loads', async () => {
  const a = await signup('Old Timer');
  await User.updateOne({ _id: a.user._id || a.user.id }, { $unset: { username: 1 } });
  const p = await call('GET', '/users/profile', null, a.token);
  assert.equal(p.status, 200);
  assert.ok(p.data.username.startsWith('old.timer'));
});
