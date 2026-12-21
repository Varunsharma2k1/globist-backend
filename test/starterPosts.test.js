// Communities' starter posts: seeded once, then ordinary posts. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');
const User = require('../src/modules/users/user.model');
const { CommunityPost, CommunityComment } = require('../src/modules/communities/community.models');
const { ensureStarterPosts } = require('../src/modules/communities/communities.starter');
const STARTER_POSTS = require('../src/modules/communities/starterPosts.data');

let server;
let base;
before(async () => {
  await connectDB();
  await User.syncIndexes();
  // A real person already uses one starter author's username: their posts must be skipped.
  await User.create({
    name: 'Real Budget Baba',
    username: 'budget_baba',
    email: `bb${Date.now()}@t.dev`,
    password: 'real-person-1',
  });
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
});
after(async () => {
  server?.close();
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

test('seeds every starter post once, with its age, score and comments', async () => {
  // budget_baba wrote one post and commented on another: both are skipped.
  const usesRealName = STARTER_POSTS.filter(
    (r) => r.author === 'budget_baba' || r.comments.some((c) => c.author === 'budget_baba')
  );
  const expected = STARTER_POSTS.length - usesRealName.length;

  assert.equal(await ensureStarterPosts(), expected);
  assert.equal(await ensureStarterPosts(), 0, 'second run adds nothing');
  assert.equal(await CommunityPost.countDocuments({ starterKey: { $ne: null } }), expected);

  const row = STARTER_POSTS.find((r) => r.key === 'p-kk-1');
  const post = await CommunityPost.findOne({ starterKey: 'p-kk-1' }).populate('user').lean();
  assert.equal(post.score, row.score);
  assert.equal(post.commentCount, row.comments.length);
  assert.equal(post.user.username, 'arjun_treks');
  assert.equal(post.user.starterAuthor, true);
  const ageHours = (Date.now() - post.createdAt.getTime()) / 3600000;
  assert.ok(Math.abs(ageHours - row.hoursAgo) < 0.1, "keeps the post's age");
  assert.equal(await CommunityComment.countDocuments({ post: post._id }), row.comments.length);

  // The real budget_baba got nothing attached to their account.
  const real = await User.findOne({ username: 'budget_baba' }).lean();
  assert.equal(await CommunityPost.countDocuments({ user: real._id }), 0);
});

test('a member can comment on and vote on a starter post; votes add to its score', async () => {
  const me = (
    await call('POST', '/auth/signup', { name: 'Member', email: `m${Date.now()}@t.dev`, password: 'starter-1' })
  ).data;
  const post = await CommunityPost.findOne({ starterKey: 'p-kk-1' }).lean();
  await call('PUT', `/communities/${post.community}/join`, null, me.token);

  const comment = await call('POST', `/communities/posts/${post._id}/comments`, { text: 'Great report!' }, me.token);
  assert.equal(comment.status < 300, true, JSON.stringify(comment.data));

  const up = await call('PUT', `/communities/posts/${post._id}/vote`, { value: 1 }, me.token);
  assert.equal(up.data.score, post.score + 1, 'one upvote on top of the starting score');
  const cleared = await call('PUT', `/communities/posts/${post._id}/vote`, { value: 0 }, me.token);
  assert.equal(cleared.data.score, post.score);

  const fresh = await CommunityPost.findById(post._id).lean();
  assert.equal(fresh.commentCount, post.commentCount + 1);
});
