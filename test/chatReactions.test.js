// Chat reactions and replies. Run: npm test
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
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
};
let n = 0;
const newUser = async () =>
  (
    await call('POST', '/api/auth/signup', {
      name: `Chatter ${n}`,
      email: `cr${Date.now()}${n++}@t.dev`,
      password: 'chat-test-pass-1',
    })
  ).data;

async function chatPair() {
  const a = await newUser();
  const b = await newUser();
  const conv = (await call('POST', '/api/chat/conversations', { userId: b.user._id }, a.token)).data.conversation;
  return { a, b, id: conv._id };
}
const send = async (id, token, body) =>
  (await call('POST', `/api/chat/conversations/${id}/messages`, body, token)).data.message;
const react = (id, mid, token, emoji) =>
  call('PUT', `/api/chat/conversations/${id}/messages/${mid}/reaction`, { emoji }, token);
const history = async (id, token) =>
  (await call('GET', `/api/chat/conversations/${id}/messages`, null, token)).data.messages;

test('react, change it, remove it: one reaction per person', async () => {
  const { a, b, id } = await chatPair();
  const m = await send(id, a.token, { text: 'Kasol this weekend?' });

  let r = await react(id, m._id, b.token, '🔥');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.reactions, [{ user: String(b.user._id), emoji: '🔥' }]);

  await react(id, m._id, a.token, '❤️');
  r = await react(id, m._id, b.token, '😂'); // replaces b's 🔥
  assert.equal(r.data.reactions.length, 2);
  assert.equal(r.data.reactions.find((x) => x.user === String(b.user._id)).emoji, '😂');

  r = await react(id, m._id, b.token, null);
  assert.deepEqual(
    r.data.reactions.map((x) => x.emoji),
    ['❤️']
  );
  const saved = (await history(id, b.token)).find((x) => x._id === m._id);
  assert.equal(saved.reactions.length, 1);
});

test('reactions: only listed emoji, only people in the chat', async () => {
  const { a, id } = await chatPair();
  const stranger = await newUser();
  const m = await send(id, a.token, { text: 'hi' });
  assert.equal((await react(id, m._id, a.token, '💩')).status, 400);
  assert.equal((await react(id, m._id, a.token, '<script>')).status, 400);
  assert.notEqual((await react(id, m._id, stranger.token, '❤️')).status, 200);
  assert.equal((await react(id, '000000000000000000000000', a.token, '❤️')).status, 404);
});

test('reply quotes the message; deleting it for everyone wipes the quote', async () => {
  const { a, b, id } = await chatPair();
  const m = await send(id, a.token, { text: 'Leaving at 6am sharp' });
  const r = await send(id, b.token, { text: 'too early 😭', replyTo: m._id });
  assert.equal(r.reply.message, m._id);
  assert.equal(r.reply.text, 'Leaving at 6am sharp');
  assert.equal(String(r.reply.sender), String(a.user._id));

  // A quote from another chat (or nonsense) is just dropped.
  const other = await chatPair();
  const foreign = await send(other.id, other.a.token, { text: 'secret' });
  const r2 = await send(id, b.token, { text: 'ok', replyTo: foreign._id });
  assert.equal(r2.reply, undefined);
  const r3 = await send(id, b.token, { text: 'ok', replyTo: 'nope' });
  assert.equal(r3.reply, undefined);

  // Reactions on it go too when it's deleted for everyone.
  await react(id, m._id, b.token, '👍');
  await call('DELETE', `/api/chat/conversations/${id}/messages/${m._id}?for=everyone`, null, a.token);
  const list = await history(id, b.token);
  const quote = list.find((x) => x._id === r._id).reply;
  assert.equal(quote.text, '');
  assert.equal(quote.deleted, true);
  const gone = list.find((x) => x._id === m._id);
  assert.equal(gone.reactions, undefined);
  assert.equal((await react(id, m._id, b.token, '❤️')).status, 404, 'no reacting to a deleted message');
});

test('plan items list who voted', async () => {
  const a = await newUser();
  const Agency = require('../src/modules/trips/agency.model');
  const Trip = require('../src/modules/trips/trip.model');
  const agency = await Agency.create({ name: 'Vote Co', rating: 4.2 });
  const trip = await Trip.create({ agency: agency._id, name: 'Bir Billing', pricePerPerson: 5000, duration: 2 });
  const plan = (await call('POST', '/api/plans', { title: 'Bir', tripId: String(trip._id) }, a.token)).data;
  const got = (await call('GET', `/api/plans/${plan._id}`, null, a.token)).data;
  assert.deepEqual(got.items[0].voterIds, [String(a.user._id)]);
});

test('edit: own text messages only, within 15 minutes; quotes follow', async () => {
  const { a, b, id } = await chatPair();
  const m = await send(id, a.token, { text: 'Meet at 7' });
  const r = await send(id, b.token, { text: 'ok', replyTo: m._id });
  const patch = (mid, token, text) => call('PATCH', `/api/chat/conversations/${id}/messages/${mid}`, { text }, token);

  assert.equal((await patch(m._id, b.token, 'hacked')).status, 403, "not someone else's");
  assert.equal((await patch(m._id, a.token, '   ')).status, 400);
  const ok = await patch(m._id, a.token, 'Meet at 8');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.text, 'Meet at 8');

  const list = await history(id, b.token);
  const saved = list.find((x) => x._id === m._id);
  assert.equal(saved.text, 'Meet at 8');
  assert.ok(saved.editedAt);
  assert.equal(list.find((x) => x._id === r._id).reply.text, 'Meet at 8');

  // Too late: pretend it was sent 20 minutes ago.
  const Message = require('../src/modules/chat/message.model');
  await Message.collection.updateOne(
    { _id: new (require('mongoose').Types.ObjectId)(m._id) },
    { $set: { createdAt: new Date(Date.now() - 20 * 60 * 1000) } }
  );
  assert.equal((await patch(m._id, a.token, 'Meet at 9')).status, 400);
});

test('group chats tell members when the others last read', async () => {
  const a = await newUser();
  const plan = (await call('POST', '/api/plans', { title: 'Spiti' }, a.token)).data;
  const inv = (await call('POST', `/api/plans/${plan._id}/invites`, null, a.token)).data;
  const b = await newUser();
  await call('POST', '/api/plans/join', { token: inv.token }, b.token);
  await call('POST', `/api/chat/conversations/${plan.conversation}/read`, null, b.token);
  const convs = (await call('GET', '/api/chat/conversations?limit=30', null, a.token)).data.conversations;
  const group = convs.find((c) => c._id === String(plan.conversation));
  assert.ok(group.readAt[String(b.user._id)], "b's read time is there");
  assert.equal(group.readAt[String(a.user._id)], undefined, 'not my own');
});
