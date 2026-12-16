/**
 * Grouped notifications for likes and follows, Instagram-style:
 *
 *     "Riya and 24 others liked your Manali tape"      (ONE inbox row)
 *
 * ── Why ────────────────────────────────────────────────────────────────
 * The simple way (one inbox row + one push per like) breaks on a popular
 * tape: 10,000 likes = 10,000 rows, 10,000 database writes and 10,000
 * pushes buzzing one phone. So:
 *
 *  1. BATCH WINDOW. The like request only does `SET NX` on a Redis key
 *     ("a window is open for this tape"). The FIRST like in a window also
 *     schedules a job to run BATCH_MS later; every other like in that
 *     window finds the key already there and does nothing more.
 *     → 1,000 likes in 10 s = 1,000 tiny Redis calls + 1 job.
 *
 *  2. ONE ROW PER GROUP. The job writes a single row per (person, group),
 *     e.g. per (tape owner, tape). It reads the truth at that moment (the
 *     tape's like count, the latest likers) and bumps the row to the top
 *     of the inbox, unread again.
 *
 *  3. LIKES NEVER PUSH (tape likes, comment likes): they only update the
 *     inbox row. Follows push only at thresholds: 1, 10, 25, 50, then
 *     doubling (100, 200, 400…). If the count jumps past several at once (3 → 60), only one
 *     push goes out, for the highest one (50). A row remembers the highest
 *     threshold it pushed (`pushedTier`) and an atomic update guards it, so
 *     a retried or duplicate job can never push twice.
 *
 *  4. WHO'S NAMED: of the recent likers, people the owner follows are
 *     named first ("Riya and 24 others", Riya being a friend), like
 *     Instagram. Everyone else is still named, never "someone".
 *
 * ── Availability over consistency (on purpose) ──────────────────────────
 *  - The inbox count lags reality by up to BATCH_MS. Fine for a feed.
 *  - Every notification step swallows its own errors: if Redis or the
 *    queue is down, the LIKE still succeeds; only its notification is
 *    skipped. A missed "Riya liked your tape" is OK; a failed like isn't.
 *  - Nothing is lost when a window's job runs: it reads the CURRENT count,
 *    so likes that arrived after the window closed are picked up by the
 *    next window (each new like after the job starts opens a new one).
 */
const logger = require('../../infra/logger');
const { cache } = require('../../infra/redis');
const { enqueue, QUEUES } = require('../../infra/queue');
const Notification = require('./notification.model');
const User = require('../users/user.model');
const Like = require('../reels/like.model');
const Follow = require('../users/follow.model');
const Comment = require('../reels/comment.model');
const CommentLike = require('../reels/commentLike.model');
const counters = require('../reels/counters');
const { celebrateLike, TRENDING } = require('./notifications.service');

// How long a batch window stays open. Env-configurable so tests can use a few ms.
const BATCH_MS = Number(process.env.NOTIFY_BATCH_MS) || 10 * 1000;
// The window key outlives the job's delay, in case the job is lost (Redis
// restart): then the key expires on its own and the next event opens a new
// window instead of the group being stuck forever.
const WINDOW_TTL_SEC = Math.ceil((BATCH_MS * 3) / 1000);
const ACTORS_SHOWN = 3; // avatars/names kept on the row ("Riya, Kabir and 22 others")
// How many of the newest likers to look at when choosing whose names to
// show (people you follow go first). Bounded, so a tape with 100k likes
// costs the same as one with 50.
const RECENT_LOOKED_AT = 50;

/**
 * Instagram-style naming: of the recent likers, people the owner FOLLOWS
 * are named first ("your friend Riya and 24 others"), then everyone else,
 * newest first within each. One extra query, on the follower+following
 * unique index, for at most RECENT_LOOKED_AT ids.
 *
 * @param owner   - who gets the notification
 * @param likerIds - recent likers, newest first
 */
async function followedFirst(owner, likerIds) {
  if (!likerIds.length) return [];
  const followed = await Follow.find({ follower: owner, following: { $in: likerIds } })
    .select('following')
    .lean();
  const isFollowed = new Set(followed.map((f) => String(f.following)));
  const mine = likerIds.filter((id) => isFollowed.has(String(id)));
  const others = likerIds.filter((id) => !isFollowed.has(String(id)));
  return [...mine, ...others].slice(0, ACTORS_SHOWN);
}

/** Push thresholds: 1, 10, 25, 50, 100, 200, 400… (doubling after 50). */
function tierFor(count) {
  if (count < 1) return 0;
  if (count < 10) return 1;
  if (count < 25) return 10;
  if (count < 50) return 25;
  let tier = 50;
  while (tier * 2 <= count) tier *= 2;
  return tier;
}

/** "Riya", "Riya and 1 other", "Riya and 24 others". */
function whoText(name, count) {
  const others = count - 1;
  if (others <= 0) return name;
  return `${name} and ${others.toLocaleString('en-IN')} ${others === 1 ? 'other' : 'others'}`;
}

// ── Each kind of group: what it's about, and how to read its current state ──
const KINDS = {
  // Likes on one tape. Group = (owner, tape).
  like: {
    groupKey: ({ reel }) => `like:${reel}`,
    async read({ user, reel }) {
      const [likes, latest] = await Promise.all([
        counters.read([reel]).then((m) => m.get(String(reel))?.likes || 0),
        // Newest likers, not counting the owner's own like (index: reel+createdAt).
        Like.find({ reel, user: { $ne: user } })
          .sort({ createdAt: -1 })
          .limit(RECENT_LOOKED_AT)
          .select('user')
          .lean(),
      ]);
      const ownLike = await Like.exists({ reel, user });
      const actors = await followedFirst(
        user,
        latest.map((l) => l.user)
      );
      return { count: Math.max(0, likes - (ownLike ? 1 : 0)), actors };
    },
    push: false, // inbox only: a phone buzz per like isn't worth it
    fields: ({ reel }) => ({ reel }),
  },

  // New followers, grouped per day: "Riya and 4 others started following you".
  follow: {
    groupKey: ({ day }) => `follow:${day}`,
    async read({ user, day }) {
      const since = new Date(`${day}T00:00:00.000Z`);
      const filter = { following: user, createdAt: { $gte: since } }; // index: following+createdAt
      const [count, latest] = await Promise.all([
        Follow.countDocuments(filter),
        Follow.find(filter).sort({ createdAt: -1 }).limit(ACTORS_SHOWN).select('follower').lean(),
      ]);
      return { count, actors: latest.map((f) => f.follower) };
    },
    pushText: (_group, name, count) => `${whoText(name, count)} started following your travels`,
    fields: () => ({}),
  },

  // Likes on one comment: "Riya and 3 others liked your comment: “…”".
  comment_like: {
    groupKey: ({ comment }) => `clike:${comment}`,
    async read({ user, comment }) {
      const [doc, latest] = await Promise.all([
        Comment.findById(comment).select('likes text').lean(),
        CommentLike.find({ comment, user: { $ne: user } }) // index: comment+createdAt
          .sort({ createdAt: -1 })
          .limit(RECENT_LOOKED_AT)
          .select('user')
          .lean(),
      ]);
      if (!doc) return { count: 0, actors: [] }; // comment deleted meanwhile
      const ownLike = await CommentLike.exists({ comment, user });
      const count = Math.max(0, (doc.likes || 0) - (ownLike ? 1 : 0));
      const actors = await followedFirst(
        user,
        latest.map((l) => l.user)
      );
      return { count, actors, text: (doc.text || '').slice(0, 120) };
    },
    push: false, // inbox only, like tape likes
    fields: ({ reel }, state) => ({ reel, text: state.text }),
  },
};

const windowKey = (type, group) => `notif:window:${group.user}:${KINDS[type].groupKey(group)}`;

/**
 * Called on the hot path (inside the like/follow request). Cheap and never
 * throws: one Redis SET NX, plus one enqueue for the first event of a window.
 *
 * @param {'like'|'follow'|'comment_like'} type
 * @param {Object} event - like: { user (tape owner), actor, reel }; follow: { user, actor };
 *   comment_like: { user (comment author), actor, comment, reel }
 */
async function groupEvent(type, { user, actor, reel, comment }) {
  try {
    if (!user || (actor && String(actor) === String(user))) return; // never for your own actions
    const group = { type, user: String(user) };
    if (type === 'like' || type === 'comment_like') group.reel = String(reel);
    if (type === 'comment_like') group.comment = String(comment);
    if (type === 'follow') group.day = new Date().toISOString().slice(0, 10); // UTC day

    const opened = await cache.setNx(windowKey(type, group), 1, WINDOW_TTL_SEC);
    if (opened) await enqueue(QUEUES.NOTIFY_GROUPS, 'flush', group, { delay: BATCH_MS });
  } catch (err) {
    // Availability first: the like/follow already happened; skip the notification.
    logger.warn('grouped notification skipped', { type, err: err.message });
  }
}

/** Fire-and-forget version for request handlers (don't make the user wait). */
function groupEventSafe(type, event) {
  groupEvent(type, event).catch(() => {});
}

/**
 * Upserts the group's one row. Two jobs for the same group racing to
 * CREATE it can collide on the unique index (E11000); the loser simply
 * retries once and then updates the row the winner made.
 */
async function upsertRow(filter, update) {
  try {
    return await Notification.findOneAndUpdate(filter, update, { upsert: true, new: true });
  } catch (err) {
    if (err.code !== 11000) throw err;
    return Notification.findOneAndUpdate(filter, update, { upsert: true, new: true });
  }
}

/**
 * The job: runs once per batch window. Writes/bumps the group's row and
 * pushes if a new threshold was reached. Registered in workers/index.js.
 */
async function processGroupJob({ data: group }) {
  const kind = KINDS[group.type];
  if (!kind) return;

  // Close the window FIRST, so an event arriving while we work opens a new
  // one (and gets its own job) instead of being missed.
  await cache.del(windowKey(group.type, group));

  const state = await kind.read(group);
  const { count, actors } = state;
  if (count < 1 || !actors.length) return; // e.g. everyone unliked again

  const row = await upsertRow(
    { user: group.user, groupKey: kind.groupKey(group) },
    {
      $set: {
        type: group.type,
        count,
        actors,
        actor: actors[0], // the person named first (someone you follow, if any)
        read: false, // new activity → unread again, back to the top
        lastActivityAt: new Date(),
        ...kind.fields(group, state),
      },
    }
  );

  // Push only when a NEW threshold is reached. The `pushedTier < tier`
  // condition makes this atomic: of two racing jobs, only one updates.
  // Kinds with `push: false` (likes) stay in the inbox and never buzz the phone.
  const tier = tierFor(count);
  if (kind.push !== false && tier > (row.pushedTier || 0)) {
    const won = await Notification.updateOne(
      { _id: row._id, pushedTier: { $lt: tier } },
      { $set: { pushedTier: tier } }
    );
    if (won.modifiedCount) {
      const name = (await User.findById(actors[0]).select('name').lean())?.name || 'Someone';
      const body = await kind.pushText(group, name, count);
      await enqueue(QUEUES.NOTIFY, 'notify', {
        userId: group.user,
        title: 'TripTape',
        body,
        data: { type: group.type, reel: group.reel || '' },
      });
    }
  }

  // Like milestones / "taking off 🔥" are checked here, once per window,
  // instead of on every single like request.
  if (group.type === 'like') {
    const since = new Date(Date.now() - TRENDING.windowMs);
    const recent = await Like.countDocuments({ reel: group.reel, createdAt: { $gte: since } });
    await celebrateLike(group.reel, count, recent);
  }
}

module.exports = { groupEvent: groupEventSafe, processGroupJob, tierFor, BATCH_MS };
