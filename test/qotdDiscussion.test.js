// Question-of-the-day discussion: post, pick tag, filter, privacy, delete. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.ANTHROPIC_API_KEY = '';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const { ensureDailyContent } = require('../src/modules/daily/daily.content');

let server;
let base;
before(async () => {
  await connectDB();
  await ensureDailyContent();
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
const newUser = async (name) =>
  (await call('POST', '/auth/signup', { name, email: `qc${Date.now()}${n++}@t.dev`, password: 'daily-test-1' })).data;

test('discuss today’s question: pick tag, filter, first names, own delete', async () => {
  const riya = await newUser('Riya Kapoor');
  const kabir = await newUser('Kabir Singh');
  const { data: q } = await call('GET', '/questions/today', null, riya.token);
  assert.equal(q.commentCount, 0);
  const [a, b] = q.options;

  await call('POST', `/questions/${q.id}/vote`, { optionId: a.id }, riya.token);
  const first = await call(
    'POST',
    `/questions/${q.id}/comments`,
    { text: '  Went last winter, magical  ', clientId: 'riya-0001' },
    riya.token
  );
  assert.equal(first.status, 201);
  assert.equal(first.data.text, 'Went last winter, magical');
  assert.deepEqual(first.data.pick, { id: a.id, name: a.name });
  assert.equal(first.data.user.name, 'Riya'); // first name only
  assert.equal(first.data.mine, true);

  // Same clientId = same comment (retry-safe).
  const again = await call(
    'POST',
    `/questions/${q.id}/comments`,
    { text: 'Went last winter, magical', clientId: 'riya-0001' },
    riya.token
  );
  assert.equal(again.data.id, first.data.id);

  // No vote yet: posts without a pick.
  const k = await call('POST', `/questions/${q.id}/comments`, { text: 'Still deciding' }, kabir.token);
  assert.equal(k.data.pick, null);

  const all = await call('GET', `/questions/${q.id}/comments`);
  assert.equal(all.data.total, 2);
  assert.equal(all.data.items[0].text, 'Still deciding'); // newest first
  assert.ok(all.data.items.every((c) => c.mine === false)); // guest
  assert.ok(!JSON.stringify(all.data).includes('@t.dev')); // no emails

  const fans = await call('GET', `/questions/${q.id}/comments?pick=${a.id}`);
  assert.deepEqual(
    fans.data.items.map((c) => c.id),
    [first.data.id]
  );
  const none = await call('GET', `/questions/${q.id}/comments?pick=${b.id}`);
  assert.equal(none.data.items.length, 0);

  assert.equal((await call('GET', '/questions/today')).data.commentCount, 2);

  // Rules: sign-in, text, own delete only.
  assert.equal((await call('POST', `/questions/${q.id}/comments`, { text: 'hi' })).status, 401);
  assert.equal((await call('POST', `/questions/${q.id}/comments`, { text: '   ' }, riya.token)).status, 400);
  assert.equal((await call('POST', `/questions/${q.id}/comments`, { text: 'x'.repeat(501) }, riya.token)).status, 400);
  assert.equal((await call('DELETE', `/questions/comments/${first.data.id}`, null, kabir.token)).status, 404);
  assert.equal((await call('DELETE', `/questions/comments/${first.data.id}`, null, riya.token)).status, 200);
  assert.equal((await call('GET', `/questions/${q.id}/comments`)).data.total, 1);
});

test('only today’s question is open; bad ids 404', async () => {
  const u = await newUser('Asha Rao');
  assert.equal((await call('GET', '/questions/notanid/comments')).status, 404);
  assert.equal((await call('GET', '/questions/507f1f77bcf86cd799439011/comments')).status, 404);
  assert.equal(
    (await call('POST', '/questions/507f1f77bcf86cd799439011/comments', { text: 'hi' }, u.token)).status,
    404
  );
});

test('@mentions: only people in the thread, only if written, and they get notified', async () => {
  const riya = await newUser('Riya Kapoor');
  const varun = await newUser('Varun Sharma');
  const stranger = await newUser('Zed Stranger');
  const { data: q } = await call('GET', '/questions/today', null, riya.token);
  const riyaId = riya.user._id;
  // Everyone has a @username now (given at sign-up), so tags use it.
  const handle = riya.user.username;
  assert.ok(handle?.startsWith('riya.kapoor'));

  await call('POST', `/questions/${q.id}/comments`, { text: 'Manali all the way' }, riya.token);

  const reply = await call(
    'POST',
    `/questions/${q.id}/comments`,
    { text: `@${handle} totally agree`, mentions: [riyaId, stranger.user._id, varun.user._id] },
    varun.token
  );
  assert.equal(reply.status, 201);
  // Riya kept; the stranger (not in the thread) and yourself dropped.
  assert.deepEqual(reply.data.mentions, [{ _id: riyaId, label: handle }]);

  // Named in mentions but not written in the text: dropped.
  const silent = await call(
    'POST',
    `/questions/${q.id}/comments`,
    { text: 'no tag here', mentions: [riyaId] },
    varun.token
  );
  assert.deepEqual(silent.data.mentions, []);

  await new Promise((r) => setTimeout(r, 300)); // notifications are fire-and-forget
  const inbox = await call('GET', '/notifications', null, riya.token);
  const list = inbox.data.notifications || inbox.data.items || inbox.data;
  const mention = list.find((item) => item.type === 'qotd_mention');
  assert.ok(mention, 'Riya is notified');
  assert.equal(String(mention.question), q.id);
  assert.equal(mention.text, `@${handle} totally agree`);
  assert.equal(list.filter((item) => item.type === 'qotd_mention').length, 1);
});
