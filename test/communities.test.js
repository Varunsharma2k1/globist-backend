// Communities are shared across devices via MongoDB. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');

process.env.SEED_ON_EMPTY = 'false';
process.env.MONGO_URI = '';
process.env.REDIS_URL = '';
// Payments off, whatever your local .env says: these tests expect bookings to
// confirm without paying (payments.test.js covers paying).
process.env.TRIPS_PAY_ONLINE = 'false';
process.env.STAYS_PAY_ONLINE = 'false';
process.env.RAZORPAY_KEY_ID = '';
process.env.RAZORPAY_KEY_SECRET = '';
process.env.RAZORPAY_WEBHOOK_SECRET = '';
process.env.RATE_LIMIT_AUTH_MAX = '1000';
process.env.RATE_LIMIT_MAX = '100000'; // this file sends far more than 300 requests a minute

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/infra/mongo');

let server;
let base;
before(async () => {
  await connectDB();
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
/** A brand-new account, created just now. */
const freshUser = async () =>
  (
    await call('POST', '/auth/signup', {
      name: `Com ${n}`,
      email: `cm${Date.now()}_${n++}@t.dev`, // "_": time 12 + n 3 and time 1 + n 23 must not both give "123",
      password: 'community-test-1',
    })
  ).data;

const User = require('../src/modules/users/user.model');
const { RULES } = require('../src/modules/communities/communities.rules');
const DAY_MS = 24 * 60 * 60 * 1000;
/** Pretend an account was made `days` ago. Written straight to the
 *  collection: Mongoose won't let an update change createdAt. */
const makeOld = (user, days) =>
  User.collection.updateOne(
    { _id: new (require('mongoose').Types.ObjectId)(user.user._id) },
    { $set: { createdAt: new Date(Date.now() - days * DAY_MS) } }
  );

/** An established account (40 days old): past every posting rule. */
const newUser = async () => {
  const u = await freshUser();
  await makeOld(u, 40);
  return u;
};

test('a post from one account is seen by another; votes and comments are shared', async () => {
  const a = await newUser();
  const b = await newUser();
  const slug = 'solo-trippies';

  assert.equal((await call('PUT', '/communities/fake-club/join', null, a.token)).status, 404);
  assert.equal((await call('POST', `/communities/${slug}/posts`, { title: 'Hi' }, a.token)).status, 403); // must join
  await call('PUT', `/communities/${slug}/join`, null, a.token);
  await call('PUT', `/communities/${slug}/join`, null, a.token); // idempotent
  await call('PUT', `/communities/${slug}/join`, null, b.token);
  assert.deepEqual((await call('GET', '/communities/mine', null, a.token)).data, [slug]);
  assert.equal((await call('GET', '/communities/stats')).data[slug].members, 2);

  const post = await call(
    'POST',
    `/communities/${slug}/posts`,
    { title: 'Anyone in Rishikesh?', body: 'Next week', flair: 'Meet-up' },
    a.token
  );
  assert.equal(post.status, 201);
  assert.equal(post.data.user.email, undefined);

  const seenByB = await call('GET', `/communities/${slug}/posts`, null, b.token);
  const p = seenByB.data.find((x) => x._id === post.data._id);
  assert.ok(p, "B sees A's post");
  assert.equal(p.isMine, false);

  const v1 = await call('PUT', `/communities/posts/${p._id}/vote`, { value: 1 }, b.token);
  const v2 = await call('PUT', `/communities/posts/${p._id}/vote`, { value: 1 }, b.token); // repeat is safe
  assert.equal(v1.data.score, 1); // a new post starts at 0; one upvote = 1
  assert.equal(v2.data.score, 1);
  await call('PUT', `/communities/posts/${p._id}/vote`, { value: 1 }, a.token);
  assert.equal((await call('PUT', `/communities/posts/${p._id}/vote`, { value: -1 }, b.token)).data.score, 0); // +1 -1
  assert.equal((await call('PUT', `/communities/posts/${p._id}/vote`, { value: 0 }, b.token)).data.score, 1);

  await call('POST', `/communities/posts/${p._id}/comments`, { text: "Me! Let's meet" }, b.token);
  const detail = await call('GET', `/communities/posts/${p._id}`, null, a.token);
  assert.equal(detail.data.commentCount, 1);
  assert.equal(detail.data.comments[0].text, "Me! Let's meet");
  assert.equal(detail.data.isMine, true);

  await call('DELETE', `/communities/${slug}/join`, null, b.token);
  assert.deepEqual((await call('GET', '/communities/mine', null, b.token)).data, []);
});

// ---------------------------------------------------------------------------
// Step 1 of the trust plan: report, auto-hide, delete your own post/comment.
// ---------------------------------------------------------------------------

const { CommunityPost } = require('../src/modules/communities/community.models');

/** n new accounts, all members of `slug`. */
const members = async (slug, count) => {
  const users = [];
  for (let i = 0; i < count; i++) {
    const u = await newUser();
    await call('PUT', `/communities/${slug}/join`, null, u.token);
    users.push(u);
  }
  return users;
};
const newPost = async (slug, author, title = `Post ${Date.now()}`) =>
  (await call('POST', `/communities/${slug}/posts`, { title }, author.token)).data;
/** The post as `viewer` sees it in the feed, or undefined if it isn't there. */
const inFeed = async (slug, postId, viewer) => {
  const res = await call('GET', `/communities/${slug}/posts?paged=1&limit=100`, null, viewer?.token);
  return res.data.posts.find((p) => p._id === postId);
};

test('an author can delete their own post; nobody else can', async () => {
  const slug = 'kedarkantha-club';
  const [author, other] = await members(slug, 2);
  const post = await newPost(slug, author);

  const byOther = await call('DELETE', `/communities/posts/${post._id}`, null, other.token);
  assert.equal(byOther.status, 403);
  assert.ok(await inFeed(slug, post._id, other), 'still there after a refused delete');

  const byAuthor = await call('DELETE', `/communities/posts/${post._id}`, null, author.token);
  assert.equal(byAuthor.status, 200);
  assert.deepEqual(byAuthor.data, { removed: true });

  // Gone for everyone, the author included, and it can't be used any more.
  assert.equal(await inFeed(slug, post._id, other), undefined);
  assert.equal(await inFeed(slug, post._id, author), undefined);
  assert.equal(await inFeed(slug, post._id), undefined); // signed out
  assert.equal((await call('GET', `/communities/posts/${post._id}`, null, author.token)).status, 404);
  assert.equal(
    (await call('POST', `/communities/posts/${post._id}/comments`, { text: 'hi' }, other.token)).status,
    404
  );
  assert.equal((await call('PUT', `/communities/posts/${post._id}/vote`, { value: 1 }, other.token)).status, 404);
  assert.equal((await call('DELETE', `/communities/posts/${post._id}`, null, author.token)).status, 404); // twice
});

test('3 reports from different people hide a post; only its author still sees it', async () => {
  const slug = 'offbeat-himalaya';
  const [author, r1, r2, r3, bystander] = await members(slug, 5);
  const post = await newPost(slug, author, 'Fake trek report');
  const report = (who, reason = 'fake') => call('POST', `/communities/posts/${post._id}/report`, { reason }, who.token);

  assert.equal((await report(author)).status, 400, "can't report your own post");
  assert.equal((await report(r1, 'boring')).status, 400, 'unknown reason');
  assert.equal((await call('POST', `/communities/posts/${post._id}/report`, { reason: 'fake' })).status, 401);

  // One person reporting again and again still counts once.
  assert.equal((await report(r1)).status, 200);
  await report(r1);
  await report(r1, 'spam');
  assert.equal((await report(r2)).status, 200);
  const still = await inFeed(slug, post._id, bystander);
  assert.ok(still, '2 distinct reporters: still visible');
  assert.equal(still.status, 'visible');
  assert.equal(still.reportCount, undefined, 'report counts are never sent to the app');

  await report(r3); // the 3rd different person
  assert.equal(await inFeed(slug, post._id, bystander), undefined, 'hidden from others');
  assert.equal(await inFeed(slug, post._id), undefined, 'hidden when signed out');
  assert.equal((await call('GET', `/communities/posts/${post._id}`, null, bystander.token)).status, 404);

  // The author still sees it, marked as under review, so they don't repost it.
  const own = await inFeed(slug, post._id, author);
  assert.equal(own.status, 'hidden');
  const ownDetail = await call('GET', `/communities/posts/${post._id}`, null, author.token);
  assert.equal(ownDetail.status, 200);
  assert.equal(ownDetail.data.status, 'hidden');

  // A hidden post can't be voted on, commented on or reported further.
  assert.equal((await call('PUT', `/communities/posts/${post._id}/vote`, { value: 1 }, bystander.token)).status, 404);
  assert.equal(
    (await call('POST', `/communities/posts/${post._id}/comments`, { text: 'x' }, author.token)).status,
    404
  );
  assert.equal((await report(bystander)).status, 404);

  // The author can still delete it.
  assert.equal((await call('DELETE', `/communities/posts/${post._id}`, null, author.token)).status, 200);
  assert.equal(await inFeed(slug, post._id, author), undefined);
});

test('a post voted down to -5 is hidden for review', async () => {
  const slug = 'spiti-riders';
  const [author, ...voters] = await members(slug, 6);
  const post = await newPost(slug, author, 'Obvious spam');

  for (const v of voters.slice(0, 4)) {
    await call('PUT', `/communities/posts/${post._id}/vote`, { value: -1 }, v.token);
  }
  assert.ok(await inFeed(slug, post._id, voters[0]), 'score -4: still visible');

  const fifth = await call('PUT', `/communities/posts/${post._id}/vote`, { value: -1 }, voters[4].token);
  assert.equal(fifth.data.score, -5);
  assert.equal(await inFeed(slug, post._id, voters[0]), undefined, 'score -5: hidden');
  assert.equal((await inFeed(slug, post._id, author)).status, 'hidden');
});

test('comments: report to hide, delete your own, and the comment count follows', async () => {
  const slug = 'homestay-hunters';
  const [author, commenter, r1, r2, r3] = await members(slug, 5);
  const post = await newPost(slug, author, 'Good homestays in Jibhi?');
  const comment = async (who, text) =>
    (await call('POST', `/communities/posts/${post._id}/comments`, { text }, who.token)).data;
  const detail = (who) => call('GET', `/communities/posts/${post._id}?paged=1`, null, who?.token);

  const spam = await comment(commenter, 'Buy followers cheap!!!');
  const real = await comment(commenter, 'Try Hotel Rivera, lovely hosts');
  const mine = await comment(author, 'Thanks!');
  assert.equal(spam.status, 'visible');
  assert.equal((await detail(r1)).data.commentCount, 3);

  // Reports on a comment
  const reportSpam = (who, reason = 'spam') =>
    call('POST', `/communities/comments/${spam._id}/report`, { reason }, who.token);
  assert.equal((await reportSpam(commenter)).status, 400, "can't report your own comment");
  await reportSpam(r1);
  await reportSpam(r2);
  await reportSpam(r3);
  const afterReports = (await detail(r1)).data;
  assert.equal(afterReports.commentCount, 2, 'a hidden comment no longer counts');
  assert.ok(!afterReports.comments.some((c) => c._id === spam._id), 'hidden from others');
  const ownView = (await detail(commenter)).data.comments.find((c) => c._id === spam._id);
  assert.equal(ownView.status, 'hidden', 'its author still sees it, under review');

  // Delete: only your own
  assert.equal((await call('DELETE', `/communities/comments/${real._id}`, null, author.token)).status, 403);
  assert.equal((await call('DELETE', `/communities/comments/${mine._id}`, null, author.token)).status, 200);
  const afterDelete = (await detail(r1)).data;
  assert.equal(afterDelete.commentCount, 1);
  assert.deepEqual(
    afterDelete.comments.map((c) => c._id),
    [real._id]
  );
  // Deleting a comment that was already hidden doesn't take the count down twice.
  assert.equal((await call('DELETE', `/communities/comments/${spam._id}`, null, commenter.token)).status, 200);
  assert.equal((await detail(r1)).data.commentCount, 1);
});

test('posts saved before moderation existed (no status field) still show', async () => {
  const slug = 'monsoon-trails';
  const [author, viewer] = await members(slug, 2);
  // Write straight to the collection, skipping the schema default, like an old row.
  const { insertedId } = await CommunityPost.collection.insertOne({
    community: slug,
    user: new (require('mongoose').Types.ObjectId)(author.user._id),
    title: 'An old post',
    body: '',
    flair: '',
    score: 0,
    commentCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const seen = await inFeed(slug, String(insertedId), viewer);
  assert.ok(seen, 'old post is in the feed');
  assert.equal(seen.status, 'visible');
  assert.equal((await call('PUT', `/communities/posts/${insertedId}/vote`, { value: 1 }, viewer.token)).status, 200);
});

// ---------------------------------------------------------------------------
// Step 2: posting rules (communities.rules.js)
// ---------------------------------------------------------------------------

const Reel = require('../src/modules/reels/reel.model');

test('a brand-new account can comment but not start a post', async () => {
  const slug = 'frames-himalaya';
  const [author] = await members(slug, 1);
  const post = await newPost(slug, author, 'Sunrise at Tungnath');

  const fresh = await freshUser();
  await call('PUT', `/communities/${slug}/join`, null, fresh.token);

  const ask = await call('GET', `/communities/${slug}/can-post`, null, fresh.token);
  assert.equal(ask.data.canPost, false);
  assert.equal(ask.data.code, 'ACCOUNT_TOO_NEW');
  assert.match(ask.data.reason, /3 days/);

  const tryPost = await call('POST', `/communities/${slug}/posts`, { title: 'Fake!' }, fresh.token);
  assert.equal(tryPost.status, 403);
  assert.equal(tryPost.data.code, 'ACCOUNT_TOO_NEW');

  // Commenting is still open to them.
  const comment = await call('POST', `/communities/posts/${post._id}/comments`, { text: 'Wow' }, fresh.token);
  assert.equal(comment.status, 201);
});

test('a new account can post once it is 3 days old', async () => {
  const slug = 'frames-himalaya';
  const u = await freshUser();
  await call('PUT', `/communities/${slug}/join`, null, u.token);

  await makeOld(u, 2.9);
  assert.equal((await call('GET', `/communities/${slug}/can-post`, null, u.token)).data.canPost, false);

  await makeOld(u, 3.1);
  const ask = await call('GET', `/communities/${slug}/can-post`, null, u.token);
  assert.equal(ask.data.canPost, true);
  assert.equal(ask.data.postsLeftToday, RULES.dailyCapOn ? 3 : null);
  assert.equal((await call('POST', `/communities/${slug}/posts`, { title: 'Day 3' }, u.token)).status, 201);
});

test('posting a tape lets a new account post straight away (a tape still processing does not)', async () => {
  const slug = 'frames-himalaya';
  const u = await freshUser();
  await call('PUT', `/communities/${slug}/join`, null, u.token);

  const reel = await Reel.create({ user: u.user._id, status: 'processing' });
  assert.equal((await call('GET', `/communities/${slug}/can-post`, null, u.token)).data.canPost, false);

  await Reel.updateOne({ _id: reel._id }, { $set: { status: 'ready' } });
  assert.equal((await call('GET', `/communities/${slug}/can-post`, null, u.token)).data.canPost, true);
  assert.equal((await call('POST', `/communities/${slug}/posts`, { title: 'My tape is up' }, u.token)).status, 201);
});

const capOff = !RULES.dailyCapOn && 'the daily post limit is turned off for now';

test('daily limit off: a new account can post more than 3 times a day', { skip: !capOff }, async () => {
  const slug = 'frames-himalaya';
  const u = await freshUser();
  await call('PUT', `/communities/${slug}/join`, null, u.token);
  await makeOld(u, 10);
  for (const title of ['One', 'Two', 'Three', 'Four']) await newPost(slug, u, title);
  const ask = await call('GET', `/communities/${slug}/can-post`, null, u.token);
  assert.deepEqual(ask.data, { canPost: true, postsLeftToday: null });
});

test('accounts under 30 days get 3 posts a day; deleting one does not give it back', { skip: capOff }, async () => {
  const slug = 'frames-himalaya';
  const u = await freshUser();
  await call('PUT', `/communities/${slug}/join`, null, u.token);
  await makeOld(u, 10);

  const first = await newPost(slug, u, 'One');
  await newPost(slug, u, 'Two');
  await call('DELETE', `/communities/posts/${first._id}`, null, u.token); // still counts
  assert.equal((await call('GET', `/communities/${slug}/can-post`, null, u.token)).data.postsLeftToday, 1);
  await newPost(slug, u, 'Three');

  const ask = await call('GET', `/communities/${slug}/can-post`, null, u.token);
  assert.equal(ask.data.canPost, false);
  assert.equal(ask.data.code, 'DAILY_POST_LIMIT');
  const fourth = await call('POST', `/communities/${slug}/posts`, { title: 'Four' }, u.token);
  assert.equal(fourth.status, 429);
  assert.equal(fourth.data.code, 'DAILY_POST_LIMIT');

  // At 30+ days there's no daily cap.
  await makeOld(u, 31);
  const later = await call('GET', `/communities/${slug}/can-post`, null, u.token);
  assert.deepEqual(later.data, { canPost: true, postsLeftToday: null });
  assert.equal((await call('POST', `/communities/${slug}/posts`, { title: 'Four' }, u.token)).status, 201);
});

test('can-post: must be a member, signed in, and the community must exist', async () => {
  const u = await newUser();
  const notMember = await call('GET', '/communities/monsoon-trails/can-post', null, u.token);
  assert.equal(notMember.data.canPost, false);
  assert.equal(notMember.data.code, 'NOT_MEMBER');
  assert.equal((await call('GET', '/communities/monsoon-trails/can-post')).status, 401);
  assert.equal((await call('GET', '/communities/no-such-club/can-post', null, u.token)).status, 404);
});

// ---------------------------------------------------------------------------
// Step 3: post types (communities.postTypes.js)
// ---------------------------------------------------------------------------

const Message = require('../src/modules/chat/message.model');
const inDays = (d) => new Date(Date.now() + d * DAY_MS).toISOString();
const postAs = (slug, who, body) => call('POST', `/communities/${slug}/posts`, body, who.token);

test('conditions posts need a place and leave the feed after 72 hours', async () => {
  const slug = 'offbeat-himalaya';
  const [author, viewer] = await members(slug, 2);
  assert.equal((await postAs(slug, author, { type: 'conditions', title: 'Road closed' })).status, 400);

  const res = await postAs(slug, author, { type: 'conditions', title: 'Rohtang closed today', place: 'Rohtang Pass' });
  assert.equal(res.status, 201);
  const hours = (new Date(res.data.expiresAt) - Date.now()) / 3600000;
  assert.ok(hours > 71.9 && hours <= 72, `expires in 72h (got ${hours})`);
  assert.ok(await inFeed(slug, res.data._id, viewer));

  // 73 hours later…
  await CommunityPost.updateOne({ _id: res.data._id }, { $set: { expiresAt: new Date(Date.now() - 3600000) } });
  assert.equal(await inFeed(slug, res.data._id, viewer), undefined, 'expired: out of the feed');
  assert.equal(await inFeed(slug, res.data._id, author), undefined);
});

test('the feed can be filtered by type; old posts count as questions', async () => {
  const slug = 'homestay-hunters';
  const [author] = await members(slug, 1);
  const q = (await postAs(slug, author, { type: 'question', title: 'Q?' })).data;
  // A report needs proof (step 4); add one straight to the database here.
  const { insertedId: reportId } = await CommunityPost.collection.insertOne({
    community: slug,
    user: new (require('mongoose').Types.ObjectId)(author.user._id),
    type: 'report',
    title: 'My trip',
    createdAt: new Date(),
  });
  const r = { _id: String(reportId) };
  const { insertedId: old } = await CommunityPost.collection.insertOne({
    community: slug,
    user: new (require('mongoose').Types.ObjectId)(author.user._id),
    title: 'Old untyped post',
    createdAt: new Date(),
  });

  const ids = async (type) =>
    (await call('GET', `/communities/${slug}/posts?paged=1&limit=100&type=${type}`)).data.posts.map((p) => p._id);
  const questions = await ids('question');
  assert.ok(questions.includes(q._id));
  assert.ok(questions.includes(String(old)), 'untyped old post is a question');
  assert.ok(!questions.includes(r._id));
  assert.deepEqual(await ids('report'), [r._id]);
  assert.ok((await ids('nonsense')).includes(r._id), 'an unknown type just means no filter');
});

test('older app builds: a flair and no type still works', async () => {
  const slug = 'solo-trippies';
  const [author] = await members(slug, 1);
  // Their "Meet-up" can't name a TripTape trip: it becomes a question.
  const meetup = await postAs(slug, author, { title: 'Meet in Rishikesh?', flair: 'Meet-up' });
  assert.equal(meetup.status, 201);
  assert.equal(meetup.data.type, 'question');
  const tip = await postAs(slug, author, { title: 'Carry cash', flair: 'Tips' });
  assert.equal(tip.data.type, 'question');
  assert.equal(tip.data.flair, 'Question');
});

test('the asker can pick (and clear) a best answer on a question', async () => {
  const slug = 'kedarkantha-club';
  const [asker, helper, other] = await members(slug, 3);
  const post = (await postAs(slug, asker, { type: 'question', title: 'Snow in March?' })).data;
  const answer = (await call('POST', `/communities/posts/${post._id}/comments`, { text: 'Yes, lots' }, helper.token))
    .data;
  const accept = (who, commentId) => call('PUT', `/communities/posts/${post._id}/accept`, { commentId }, who.token);

  assert.equal((await accept(other, answer._id)).status, 403, 'only the asker');
  assert.equal((await accept(asker, '64b000000000000000000000')).status, 404, 'comment must be on this post');
  const ok = await accept(asker, answer._id);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.acceptedComment, answer._id);
  assert.equal(
    (await call('GET', `/communities/posts/${post._id}`, null, other.token)).data.acceptedComment,
    answer._id
  );

  assert.equal((await accept(asker, null)).data.acceptedComment, null);

  const conditions = (await postAs(slug, asker, { type: 'conditions', title: 'Snowing', place: 'Sankri' })).data;
  const onOther = await call('PUT', `/communities/posts/${conditions._id}/accept`, { commentId: null }, asker.token);
  assert.equal(onOther.status, 400, 'only questions have a best answer');
});

// ---------------------------------------------------------------------------
// Step 4: "Been there" badge and proof for trip reports (communities.trust.js)
// ---------------------------------------------------------------------------

const { Types } = require('mongoose');
const oid = (id) => new Types.ObjectId(String(id));

/**
 * A region, a trip in it and a way to book it, written straight to the
 * database (the real models need many fields that don't matter here).
 * spiti-riders and homestay-hunters cover 'himachal-pradesh' (catalog).
 */
let himachal;
const himachalRegion = async () => {
  if (himachal) return himachal;
  const regionId = new Types.ObjectId();
  await Region.collection.insertOne({
    _id: regionId,
    name: 'Himachal Pradesh',
    key: 'himachal-pradesh',
    subLocations: ['Kaza', 'Manali'],
  });
  const tripId = new Types.ObjectId();
  await Trip.collection.insertOne({ _id: tripId, title: 'Spiti Winter Circuit', region: regionId });
  himachal = { regionId, tripId };
  return himachal;
};
const bookTrip = async (user, { status = 'completed', companions = [] } = {}) => {
  const { tripId } = await himachalRegion();
  const { insertedId } = await Booking.collection.insertOne({
    user: oid(user.user._id),
    trip: tripId,
    agency: new Types.ObjectId(),
    checkIn: new Date(Date.now() - 10 * DAY_MS),
    checkOut: new Date(Date.now() - 5 * DAY_MS),
    status,
    companions: companions.map((c) => ({ user: oid(c.user._id) })),
  });
  return String(insertedId);
};
const Region = require('../src/modules/trips/region.model');
const Trip = require('../src/modules/trips/trip.model');
const Booking = require('../src/modules/booking/booking.model');

test('"Been there": a completed booking in the region, as booker or companion', async () => {
  const slug = 'spiti-riders';
  const [traveller, friend, notYet, stranger] = await members(slug, 4);
  await bookTrip(traveller, { companions: [friend] });
  await bookTrip(notYet, { status: 'confirmed' }); // trip hasn't happened yet

  const badgesOf = async (who) => (await inFeed(slug, (await newPost(slug, who))._id, stranger)).authorBadges;
  assert.deepEqual(await badgesOf(traveller), ['been-there']);
  assert.deepEqual(await badgesOf(friend), ['been-there'], 'a companion on the booking travelled too');
  assert.deepEqual(await badgesOf(notYet), [], 'a booking that is not completed does not count');
  assert.deepEqual(await badgesOf(stranger), []);

  // Himachal doesn't count in an Uttarakhand community.
  await call('PUT', '/communities/kedarkantha-club/join', null, traveller.token);
  const elsewhere = await newPost('kedarkantha-club', traveller);
  assert.deepEqual((await inFeed('kedarkantha-club', elsewhere._id, stranger)).authorBadges, []);

  // Comments carry the badge too, on the post page and when just posted.
  const q = await newPost(slug, stranger, 'Is the Kaza road open in Jan?');
  const reply = await call(
    'POST',
    `/communities/posts/${q._id}/comments`,
    { text: 'Yes, chains needed' },
    traveller.token
  );
  assert.deepEqual(reply.data.authorBadges, ['been-there']);
  const page = await call('GET', `/communities/posts/${q._id}?paged=1`, null, stranger.token);
  assert.deepEqual(page.data.comments[0].authorBadges, ['been-there']);
  assert.deepEqual(page.data.authorBadges, []);
});

test('agency accounts get the "Operator" badge', async () => {
  const slug = 'homestay-hunters';
  const [agency, viewer] = await members(slug, 2);
  await User.collection.updateOne({ _id: oid(agency.user._id) }, { $set: { role: 'agency' } });
  const post = await newPost(slug, agency, 'Rooms open in Jibhi this winter');
  assert.deepEqual((await inFeed(slug, post._id, viewer)).authorBadges, ['operator']);
});

test('trip reports need proof: a completed booking or your own tape from the region', async () => {
  const slug = 'spiti-riders';
  const [author, other] = await members(slug, 2);
  const report = (who, proof) =>
    call('POST', `/communities/${slug}/posts`, { type: 'report', title: '8 days in Spiti', proof }, who.token);

  const none = await report(author);
  assert.equal(none.status, 400);
  assert.equal(none.data.code, 'PROOF_REQUIRED');

  // Nothing to offer yet
  assert.deepEqual((await call('GET', `/communities/${slug}/report-proofs`, null, author.token)).data, {
    bookings: [],
    tapes: [],
    hasMore: false,
  });

  const bookingId = await bookTrip(author);
  const othersBooking = await bookTrip(other);
  await Reel.create({ user: author.user._id, status: 'ready', location: 'Kaza, Spiti' }); // in Himachal
  await Reel.create({ user: author.user._id, status: 'ready', location: 'Baga Beach, Goa' }); // not
  const goodTape = await Reel.findOne({ user: author.user._id, location: 'Kaza, Spiti' }).lean();

  const offers = (await call('GET', `/communities/${slug}/report-proofs`, null, author.token)).data;
  assert.deepEqual(
    offers.bookings.map((b) => [b._id, b.title]),
    [[bookingId, 'Spiti Winter Circuit']]
  );
  assert.deepEqual(
    offers.tapes.map((t) => t.location),
    ['Kaza, Spiti'],
    'only tapes from the region'
  );

  assert.equal((await report(author, { booking: othersBooking })).status, 400, "someone else's booking");

  const byBooking = await report(author, { booking: bookingId });
  assert.equal(byBooking.status, 201);
  assert.deepEqual(byBooking.data.proof, { kind: 'booking', label: 'Spiti Winter Circuit', reel: null });
  assert.ok(!JSON.stringify(byBooking.data).includes(bookingId), 'the booking id is never sent');

  const byTape = await report(author, { reel: String(goodTape._id) });
  assert.equal(byTape.status, 201);
  assert.deepEqual(byTape.data.proof, { kind: 'tape', label: 'Kaza, Spiti', reel: String(goodTape._id) });
});

test('communities with no region: any tape is proof; old builds\u2019 "Trek Report" becomes a question', async () => {
  const slug = 'solo-trippies';
  const [author] = await members(slug, 1);
  const tape = await Reel.create({ user: author.user._id, status: 'ready', location: 'Hampi' });
  const res = await postAs(slug, author, { type: 'report', title: 'Hampi solo', proof: { reel: String(tape._id) } });
  assert.equal(res.status, 201);
  assert.equal(res.data.proof.kind, 'tape');

  const old = await postAs(slug, author, { title: 'My trek', flair: 'Trek Report' });
  assert.equal(old.status, 201);
  assert.equal(old.data.type, 'question');
});

// ---------------------------------------------------------------------------
// Step 5: moderators, rules, review queue, pins, bans (communities.moderation.js)
// ---------------------------------------------------------------------------

const { CommunityModerator, CommunityModAction } = require('../src/modules/communities/community.models');
const makeModerator = (user, community) => CommunityModerator.create({ user: user.user._id, community });
/** Hide a post the normal way: 3 different people report it. */
const hideByReports = async (slug, postId) => {
  for (const r of await members(slug, 3)) {
    await call('POST', `/communities/posts/${postId}/report`, { reason: 'fake' }, r.token);
  }
};

test('info: rules for everyone; joined / moderator / banned for the viewer', async () => {
  const slug = 'monsoon-trails';
  const [mod, member] = await members(slug, 2);
  await makeModerator(mod, slug);

  const guest = (await call('GET', `/communities/${slug}/info`)).data;
  assert.ok(guest.rules.length >= 4);
  assert.deepEqual([guest.joined, guest.isModerator, guest.banned], [false, false, false]);

  const asMember = (await call('GET', `/communities/${slug}/info`, null, member.token)).data;
  assert.deepEqual([asMember.joined, asMember.isModerator], [true, false]);
  assert.equal((await call('GET', `/communities/${slug}/info`, null, mod.token)).data.isModerator, true);

  const spiti = (await call('GET', '/communities/spiti-riders/info')).data;
  assert.ok(
    spiti.rules.some((r) => /must say the date\./.test(r)),
    'a community can add its own rules'
  );
});

test('review queue: only moderators; shows hidden posts and comments with report reasons', async () => {
  const slug = 'frames-himalaya';
  const [mod, author, outsider] = await members(slug, 3);
  await makeModerator(mod, slug);
  const post = await newPost(slug, author, 'Fake summit photo');
  await hideByReports(slug, post._id);

  const ok = await newPost(slug, author, 'Fine post');
  const comment = (await call('POST', `/communities/posts/${ok._id}/comments`, { text: 'spam!!' }, outsider.token))
    .data;
  for (const r of await members(slug, 3)) {
    await call('POST', `/communities/comments/${comment._id}/report`, { reason: 'spam' }, r.token);
  }

  assert.equal((await call('GET', `/communities/${slug}/mod-queue`, null, outsider.token)).status, 403);
  const q = (await call('GET', `/communities/${slug}/mod-queue`, null, mod.token)).data;
  const inQueue = q.posts.find((p) => p._id === post._id);
  assert.ok(inQueue);
  assert.deepEqual(inQueue.reasons, { fake: 3 });
  const c = q.comments.find((x) => x._id === comment._id);
  assert.ok(c);
  assert.equal(c.postTitle, 'Fine post');
  assert.deepEqual(c.reasons, { spam: 3 });

  // A moderator of another community can't see this queue.
  const [otherMod] = await members('monsoon-trails', 1);
  await makeModerator(otherMod, 'monsoon-trails');
  assert.equal((await call('GET', `/communities/${slug}/mod-queue`, null, otherMod.token)).status, 403);
});

test('restore puts a hidden post back, and reports alone no longer hide it', async () => {
  const slug = 'frames-himalaya';
  const [mod, author, viewer] = await members(slug, 3);
  await makeModerator(mod, slug);
  const post = await newPost(slug, author, 'Real photo, wrongly reported');
  await hideByReports(slug, post._id);
  assert.equal(await inFeed(slug, post._id, viewer), undefined);

  assert.equal((await call('PUT', `/communities/posts/${post._id}/restore`, null, viewer.token)).status, 403);
  const restored = await call('PUT', `/communities/posts/${post._id}/restore`, null, mod.token);
  assert.equal(restored.status, 200);
  assert.ok(await inFeed(slug, post._id, viewer), 'back in the feed');
  assert.equal(
    (await call('PUT', `/communities/posts/${post._id}/restore`, null, mod.token)).status,
    400,
    'not hidden'
  );

  await hideByReports(slug, post._id); // 3 more people report it
  assert.ok(await inFeed(slug, post._id, viewer), 'a moderator has looked: reports alone do not hide it');

  const logged = await CommunityModAction.findOne({ post: post._id, action: 'restore' }).lean();
  assert.equal(String(logged.moderator), mod.user._id);
});

test('restoring a hidden comment brings back its count', async () => {
  const slug = 'frames-himalaya';
  const [mod, author, commenter] = await members(slug, 3);
  await makeModerator(mod, slug);
  const post = await newPost(slug, author, 'Q');
  const c = (await call('POST', `/communities/posts/${post._id}/comments`, { text: 'ok' }, commenter.token)).data;
  for (const r of await members(slug, 3)) {
    await call('POST', `/communities/comments/${c._id}/report`, { reason: 'spam' }, r.token);
  }
  const count = async () => (await call('GET', `/communities/posts/${post._id}`, null, author.token)).data.commentCount;
  assert.equal(await count(), 0);
  assert.equal((await call('PUT', `/communities/comments/${c._id}/restore`, null, mod.token)).status, 200);
  assert.equal(await count(), 1);
});

test('moderators can remove anyone’s post or comment in their community (logged)', async () => {
  const slug = 'kedarkantha-club';
  const [mod, author, other] = await members(slug, 3);
  await makeModerator(mod, slug);
  const post = await newPost(slug, author, 'Selling followers');
  const c = (await call('POST', `/communities/posts/${post._id}/comments`, { text: 'dm me' }, author.token)).data;

  assert.equal((await call('DELETE', `/communities/comments/${c._id}`, null, other.token)).status, 403);
  assert.equal((await call('DELETE', `/communities/comments/${c._id}`, null, mod.token)).status, 200);
  assert.equal((await call('DELETE', `/communities/posts/${post._id}`, null, mod.token)).status, 200);
  assert.equal(await inFeed(slug, post._id, other), undefined);
  assert.equal(await CommunityModAction.countDocuments({ moderator: mod.user._id, action: 'remove' }), 2);

  // Not their community: refused.
  const elsewhere = await newPost(
    'monsoon-trails',
    await (async () => {
      const [u] = await members('monsoon-trails', 1);
      return u;
    })()
  );
  assert.equal((await call('DELETE', `/communities/posts/${elsewhere._id}`, null, mod.token)).status, 403);
});

test('pins: moderators only, at most 3, shown on the first page', async () => {
  const slug = 'offbeat-himalaya';
  const [mod, author] = await members(slug, 2);
  await makeModerator(mod, slug);
  const posts = [];
  for (let i = 0; i < 4; i++) posts.push(await newPost(slug, i < 2 ? author : mod, `Guide ${i}`));
  const pin = (who, id, pinned = true) => call('PUT', `/communities/posts/${id}/pin`, { pinned }, who.token);

  assert.equal((await pin(author, posts[0]._id)).status, 403);
  for (const p of posts.slice(0, 3)) assert.equal((await pin(mod, p._id)).status, 200);
  const fourth = await pin(mod, posts[3]._id);
  assert.equal(fourth.status, 400);
  assert.match(fourth.data.message, /at most 3/);

  const firstPage = (await call('GET', `/communities/${slug}/posts?paged=1&limit=2`)).data;
  assert.deepEqual(
    firstPage.pinned.map((p) => p._id).sort(),
    posts
      .slice(0, 3)
      .map((p) => p._id)
      .sort()
  );
  assert.ok(firstPage.pinned.every((p) => p.pinned === true));
  const next = (
    await call('GET', `/communities/${slug}/posts?paged=1&limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`)
  ).data;
  assert.equal(next.pinned, undefined, 'only the first page carries the pinned list');

  await pin(mod, posts[0]._id, false);
  assert.equal((await pin(mod, posts[3]._id)).status, 200, 'room again after an unpin');
});

test('a banned user can read but not post or comment; leaving and rejoining does not lift it', async () => {
  const slug = 'homestay-hunters';
  const [mod, troll, author] = await members(slug, 3);
  await makeModerator(mod, slug);
  const post = await newPost(slug, author, 'Best homestay in Tosh?');
  const ban = (who, target, banned = true) =>
    call('PUT', `/communities/${slug}/bans/${target.user._id}`, { banned, reason: 'spam' }, who.token);

  assert.equal((await ban(author, troll)).status, 403, 'only moderators');
  assert.equal((await ban(mod, mod)).status, 400, "can't ban yourself");
  assert.equal((await ban(mod, troll)).status, 200);

  const tryPost = await postAs(slug, troll, { type: 'question', title: 'hi' });
  assert.equal(tryPost.status, 403);
  assert.equal(tryPost.data.code, 'BANNED');
  const tryComment = await call('POST', `/communities/posts/${post._id}/comments`, { text: 'buy now' }, troll.token);
  assert.equal(tryComment.status, 403);
  assert.equal(tryComment.data.code, 'BANNED');
  assert.ok(await inFeed(slug, post._id, troll), 'can still read');
  assert.equal((await call('GET', `/communities/${slug}/info`, null, troll.token)).data.banned, true);

  await call('DELETE', `/communities/${slug}/join`, null, troll.token);
  await call('PUT', `/communities/${slug}/join`, null, troll.token);
  assert.equal((await postAs(slug, troll, { type: 'question', title: 'hi again' })).data.code, 'BANNED');

  // A moderator can't be banned by another moderator.
  const [mod2] = await members(slug, 1);
  await makeModerator(mod2, slug);
  assert.equal((await ban(mod, mod2)).status, 400);

  assert.equal((await ban(mod, troll, false)).status, 200);
  assert.equal((await postAs(slug, troll, { type: 'question', title: 'sorry' })).status, 201);
});

// ---------------------------------------------------------------------------
// Photos on posts (communities.photos.js) and the trip list's "View all"

const storage = require('../src/infra/storage');
const crypto = require('crypto');
/** Pretend the app uploaded a photo for `who`: returns its public URL. */
const uploadedPhoto = async (who) => {
  const key = `posts/${who.user._id}/${crypto.randomBytes(12).toString('hex')}.jpg`;
  await storage.putObject({ key, body: Buffer.from('jpeg'), contentType: 'image/jpeg' });
  return storage.publicUrl(key);
};

test('post photos: a size-locked upload URL, up to 4 of your own uploaded photos', async () => {
  const slug = 'monsoon-trails';
  const [a, b, c, d, e] = await members(slug, 5);

  const target = await call('POST', '/media/post-photo-upload-url', { contentType: 'image/jpeg', size: 1000 }, a.token);
  assert.equal(target.status, 200);
  assert.ok(target.data.key.startsWith(`posts/${a.user._id}/`));
  assert.ok(target.data.publicUrl.endsWith(target.data.key));
  const tooBig = { contentType: 'image/jpeg', size: 9 * 1024 * 1024 };
  assert.equal((await call('POST', '/media/post-photo-upload-url', tooBig, a.token)).status, 413);

  const photos = [await uploadedPhoto(a), await uploadedPhoto(a)];
  const ok = await postAs(slug, a, { type: 'question', title: 'Which trail is open?', photos });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.data.photos, photos);

  const five = await Promise.all([1, 2, 3, 4, 5].map(() => uploadedPhoto(b)));
  assert.equal((await postAs(slug, b, { title: 'Too many', photos: five })).status, 400);

  // Someone else's photo, or any other link: refused.
  const theirs = await uploadedPhoto(a);
  assert.equal((await postAs(slug, c, { title: 'Not mine', photos: [theirs] })).data.code, 'BAD_PHOTO');
  assert.equal((await postAs(slug, c, { title: 'A link', photos: ['https://x.dev/a.jpg'] })).status, 400);

  // A URL in the right place but never uploaded: refused.
  const missing = storage.publicUrl(`posts/${d.user._id}/${'a'.repeat(24)}.jpg`);
  assert.equal((await postAs(slug, d, { title: 'Ghost', photos: [missing] })).data.code, 'PHOTO_NOT_UPLOADED');

  const plain = await postAs(slug, e, { title: 'No photos' });
  assert.equal(plain.status, 201);
  assert.equal(plain.data.photos, undefined);
});

test('report proofs: ?limit gives the latest few and says if there are more', async () => {
  const slug = 'solo-trippies'; // no region: any tape counts
  const [author] = await members(slug, 1);
  // Oldest first, a minute apart (written straight in, so createdAt sticks).
  const places = ['Hampi', 'Gokarna', 'Varkala', 'Munnar', 'Ooty', 'Hampi'];
  await Reel.collection.insertMany(
    places.map((location, i) => ({
      user: oid(author.user._id),
      status: 'ready',
      location,
      createdAt: new Date(Date.now() - (places.length - i) * 60 * 1000),
    }))
  );
  const get = (q) => call('GET', `/communities/${slug}/report-proofs${q}`, null, author.token);

  const few = (await get('?limit=4')).data;
  assert.equal(few.tapes.length, 4);
  assert.equal(few.hasMore, true);
  assert.equal(few.tapes[0].location, 'Hampi', 'latest first');

  const all = (await get('')).data;
  assert.deepEqual(
    all.tapes.map((t) => t.location),
    ['Hampi', 'Ooty', 'Munnar', 'Varkala', 'Gokarna'],
    'each place once'
  );
  assert.equal(all.hasMore, false);
});

// ---------------------------------------------------------------------------
// "Join my trip" (communities.joinTrip.js): finding company goes through a booking

const Agency = require('../src/modules/trips/agency.model');
/** A live Spiti trip with two upcoming dates (and one sold out). */
const spitiTrip = async () => {
  const { regionId } = await himachalRegion();
  const agency = await Agency.collection.insertOne({ name: 'Spiti Riders Co' });
  const tripId = new Types.ObjectId();
  const start = (d) => new Date(`${inDays(d).slice(0, 10)}T00:00:00.000Z`);
  await Trip.collection.insertOne({
    _id: tripId,
    name: 'Spiti Circuit by Bike',
    places: ['Kaza', 'Chandratal'],
    region: regionId,
    agency: agency.insertedId,
    duration: 7,
    pricePerPerson: 20000,
    departures: [
      { start: start(20), end: start(27), status: 'open', seatsLeft: 10 },
      { start: start(40), end: start(47), status: 'open', seatsLeft: 10 },
      { start: start(30), end: start(37), status: 'sold_out', seatsLeft: 0 },
    ],
  });
  return { tripId: String(tripId), date: inDays(20).slice(0, 10), later: inDays(40).slice(0, 10) };
};
const joinBody = (trip, over = {}) => ({
  type: 'buddy',
  title: 'Need 2 riders',
  buddy: { trip: trip.tripId, date: trip.date },
  ...over,
});
const book = (who, trip, date, communityPostId) =>
  call('POST', '/bookings', { tripId: trip.tripId, checkIn: date, adults: 1, communityPostId }, who.token);

test('join my trip: needs a TripTape trip and one of its upcoming dates', async () => {
  const slug = 'spiti-riders';
  const trip = await spitiTrip();
  const [a, b, c, d, author, viewer] = await members(slug, 6);

  const noTrip = await postAs(slug, a, { type: 'buddy', title: 'Spiti?', buddy: {} });
  assert.equal(noTrip.data.code, 'TRIP_REQUIRED');
  const soldOut = joinBody(trip, { buddy: { trip: trip.tripId, date: inDays(30).slice(0, 10) } });
  assert.equal((await postAs(slug, b, soldOut)).data.code, 'BAD_DATE');
  const randomDay = joinBody(trip, { buddy: { trip: trip.tripId, date: inDays(21).slice(0, 10) } });
  assert.equal((await postAs(slug, c, randomDay)).data.code, 'BAD_DATE');
  const noDate = joinBody(trip, { buddy: { trip: trip.tripId } });
  assert.equal((await postAs(slug, d, noDate)).data.code, 'BAD_DATE');

  const created = await postAs(slug, author, joinBody(trip));
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const p = await inFeed(slug, created.data._id, viewer);
  assert.equal(p.flair, 'Join my trip');
  assert.equal(p.place, 'Kaza, Chandratal');
  assert.equal(p.buddy.tripName, 'Spiti Circuit by Bike');
  assert.equal(p.buddy.trip, trip.tripId);
  assert.equal(p.buddy.startDate.slice(0, 10), trip.date);
  assert.deepEqual([p.buddy.booked, p.buddy.joined, p.buddy.bookedByMe], [false, 0, false]);
});

test('joinable trips: your booked trips first, then trips for a searched place', async () => {
  const slug = 'spiti-riders';
  const trip = await spitiTrip();
  const [user] = await members(slug, 1);
  const get = (place) =>
    call('GET', `/communities/${slug}/joinable-trips?place=${encodeURIComponent(place)}`, null, user.token);

  const none = (await get('')).data;
  assert.deepEqual(none, { booked: [], trips: [] });

  const found = (await get('Kaza, Himachal Pradesh')).data.trips.find((t) => t._id === trip.tripId);
  assert.ok(found, 'a trip listing Kaza');
  assert.deepEqual(
    found.dates.map((x) => x.date),
    [trip.date, trip.later],
    'upcoming dates only, soonest first, sold out left out'
  );
  assert.ok(
    (await get('Tabo, Himachal Pradesh')).data.trips.some((t) => t._id === trip.tripId),
    'by region too'
  );
  assert.equal((await get('Goa')).data.trips.length, 0);

  assert.equal((await book(user, trip, trip.later)).status, 201);
  const mine = (await get('')).data.booked;
  assert.deepEqual(
    mine.map((t) => [t._id, t.dates[0].date]),
    [[trip.tripId, trip.later]]
  );
});

test('booking from the post credits its author, counts the join, and opens messaging', async () => {
  const slug = 'spiti-riders';
  const trip = await spitiTrip();
  const [author, joiner, stranger] = await members(slug, 3);
  const post = (await postAs(slug, author, joinBody(trip))).data;
  const ask = (who) => call('POST', `/communities/posts/${post._id}/join-request`, null, who.token);

  // Not booked yet: no chat, so plans can't leave TripTape before a booking.
  assert.equal((await ask(joiner)).data.code, 'BOOK_FIRST');

  // The author books: the post says so.
  assert.equal((await book(author, trip, trip.date)).status, 201);
  assert.equal((await inFeed(slug, post._id, stranger)).buddy.booked, true);

  // A booking on another date doesn't count as joining this post.
  const other = await book(stranger, trip, trip.later, post._id);
  assert.equal(other.status, 201);
  assert.equal((await Booking.findById(other.data._id).lean()).communityPost, undefined);

  // The joiner books the same date from the post: the author is the referrer.
  const res = await book(joiner, trip, trip.date, post._id);
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const saved = await Booking.findById(res.data._id).lean();
  assert.equal(String(saved.communityPost), post._id);
  assert.equal(String(saved.referredBy), String(author.user._id));

  const seen = await inFeed(slug, post._id, joiner);
  assert.deepEqual([seen.buddy.joined, seen.buddy.bookedByMe], [1, true]);

  // Now they can message the author.
  const chat = await ask(joiner);
  assert.equal(chat.status, 200);
  const messages = await Message.find({ conversation: chat.data.conversation._id }).lean();
  assert.match(messages[0].text, /booked Spiti Circuit by Bike/);
});

// ── Feed order: New and Trending (communities.trending.js) ──

const { trendingTime, ensureTrendingTimes } = require('../src/modules/communities/communities.trending');
const HOUR_MS = 60 * 60 * 1000;

test('trending time: posting time moved later by votes, a day per 10× the points', () => {
  const postedAt = new Date('2026-12-01T10:00:00.000Z');
  const hoursMoved = (score) => (trendingTime(score, postedAt).getTime() - postedAt.getTime()) / HOUR_MS;
  assert.equal(hoursMoved(0), 0); // no votes: same place as in New
  assert.equal(Math.round(hoursMoved(9)), 24); // 9 points: one day
  assert.equal(Math.round(hoursMoved(99)), 48); // 99 points: two days
  assert.equal(Math.round(hoursMoved(-9)), -24); // downvoted: acts older
  assert.ok(hoursMoved(1) > 0 && hoursMoved(1) < hoursMoved(3)); // every point counts
});

test('New is newest first; Trending lifts an upvoted older post above a newer one', async () => {
  const slug = 'monsoon-trails';
  const [author, ...voters] = await members(slug, 4);
  const older = await newPost(slug, author, 'Older post, 3 upvotes');
  const newer = await newPost(slug, author, 'Newer post, no votes');
  for (const v of voters) await call('PUT', `/communities/posts/${older._id}/vote`, { value: 1 }, v.token);

  const feed = async (sort) =>
    (await call('GET', `/communities/${slug}/posts?paged=1&limit=100&sort=${sort}`)).data.posts.map((p) => p._id);
  const newFeed = await feed('new');
  const trendingFeed = await feed('trending');

  assert.ok(newFeed.indexOf(newer._id) < newFeed.indexOf(older._id), 'New: the newer post first');
  assert.ok(trendingFeed.indexOf(older._id) < trendingFeed.indexOf(newer._id), 'Trending: 3 upvotes lift it');

  // No sort (older app builds) is New.
  assert.deepEqual(await feed(''), newFeed);
});

test('Trending pages through every post once, in the same order as one big page', async () => {
  const slug = 'monsoon-trails';
  const [author, voter] = await members(slug, 2);
  for (let i = 0; i < 5; i++) {
    const post = await newPost(slug, author, `Paging ${i}`);
    if (i % 2) await call('PUT', `/communities/posts/${post._id}/vote`, { value: 1 }, voter.token);
  }
  const oneBigPage = (await call('GET', `/communities/${slug}/posts?paged=1&limit=100&sort=trending`)).data.posts;

  const walked = [];
  let cursor = null;
  do {
    const query = `paged=1&limit=3&sort=trending${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const { data } = await call('GET', `/communities/${slug}/posts?${query}`);
    walked.push(...data.posts.map((p) => p._id));
    cursor = data.nextCursor;
  } while (cursor);

  assert.deepEqual(
    walked,
    oneBigPage.map((p) => p._id)
  );
});

test('posts saved without a trending time get one on server start', async () => {
  const author = await newUser();
  const createdAt = new Date(Date.now() - 5 * HOUR_MS);
  // Straight into the collection, like a post saved before Trending existed.
  const { insertedId } = await CommunityPost.collection.insertOne({
    community: 'monsoon-trails',
    user: new (require('mongoose').Types.ObjectId)(author.user._id),
    title: 'From before Trending',
    score: 9,
    status: 'visible',
    createdAt,
  });

  assert.ok((await ensureTrendingTimes()) >= 1);
  const saved = await CommunityPost.findById(insertedId).lean();
  assert.equal(saved.trendingAt.getTime(), trendingTime(9, createdAt).getTime());
  assert.equal(await ensureTrendingTimes(), 0); // nothing left to fill in
});
