/**
 * Notifications (HLD notifier). Other modules call `notify(userId, msg)`;
 * delivery happens on the NOTIFY queue so a slow FCM/SMS/SES call never
 * blocks a request. Channels: push always; sms/email when asked.
 */
const { parseCursor, olderThan, pageSize, page } = require('../../shared/cursor');
const User = require('../users/user.model');
const Notification = require('./notification.model');
const { enqueue, QUEUES } = require('../../infra/queue');
const { sendPush } = require('../../integrations/push');
const { sendOtpSms } = require('../../integrations/sms');
const { sendEmail } = require('../../integrations/email');

/** msg: { title, body, data?, email?: { subject, text, html }, smsOtp?: string } */
function notify(userId, msg) {
  return enqueue(QUEUES.NOTIFY, 'notify', { userId: String(userId), ...msg });
}

/** Queue processor (run by the worker, or inline without Redis). */
async function processNotifyJob({ data }) {
  const user = await User.findById(data.userId).select('deviceTokens email phone');
  if (!user) return;
  const tokens = (user.deviceTokens || []).map((d) => d.token);
  if (data.title && tokens.length) {
    const { invalidTokens } = await sendPush(tokens, { title: data.title, body: data.body, data: data.data || {} });
    if (invalidTokens.length) {
      await User.updateOne({ _id: user._id }, { $pull: { deviceTokens: { token: { $in: invalidTokens } } } });
    }
  }
  if (data.email && user.email) await sendEmail({ to: user.email, ...data.email });
  if (data.smsOtp && user.phone) await sendOtpSms(user.phone, data.smsOtp);
}

async function registerDevice(userId, { token, platform = 'android' }) {
  await User.updateOne({ _id: userId }, { $pull: { deviceTokens: { token } } });
  await User.updateOne(
    { _id: userId },
    { $push: { deviceTokens: { $each: [{ token, platform, updatedAt: new Date() }], $slice: -10 } } }
  );
}

const unregisterDevice = (userId, token) => User.updateOne({ _id: userId }, { $pull: { deviceTokens: { token } } });

const Reel = require('../reels/reel.model');

// Push copy speaks to the feeling ("someone liked YOUR Manali tape"), never
// generic nagging like "we miss you". `place` is "" or " from Manali".
const PUSH_TEXT = {
  like: (name, _text, place) => `${name} liked your tape${place} ❤️`,
  comment: (name, text) => `${name} on your tape: “${text}”`,
  comment_reply: (name, text) => `${name} replied to your comment: “${text}”`,
  follow: (name) => `${name} started following your travels`,
  booking: (_name, text) => `You're going! ${text} is booked 🎒`,
  milestone: (_name, text) => text,
  trending: (_name, text) => text,
  booking_paid: (name, text) => `${name} says they paid for ${text}. Not your customer? Tell us.`,
  new_booking: (name, text) => `New booking 🎉 ${name} booked ${text}`,
  booking_cancelled: (name, text) =>
    `${name} cancelled your ${text} booking. Any points you used are back in your wallet.`,
  rate_trip: (_name, text) => `How was ${text}? Tap to rate it ⭐`,
  plan_joined: (name, text) => `${name} joined your plan “${text}”`,
  plan_join_request: (name, text) => `${name} asked to join “${text}”`,
  plan_item_added: (name, text) => `${name} shortlisted ${text}`,
  plan_decided: (name, text) => `It's decided: ${text} 🎒 Tap to book your seat`,
  plan_poll: (name, text) => `${name} started a vote: ${text} 🗳️`,
  plan_removed: (_name, text) => `You were removed from the plan “${text}”`,
  traveller_cancelled: (name, text) => `${name} cancelled their ${text} booking. Their seats are free again.`,
  // Stays: the server writes the sentence (with the refund amount).
  stay_cancelled: (name, text) => `${name} ${text}`,
  stay_refunded: (_name, text) => text,
  rating_reply: (name, text) => `${name} replied to your review: “${text}”`,
  pass_joined: (name, text) => `${name} joined your ${text} pass 🎒`,
};

const placeOf = (location) =>
  String(location || '')
    .split(',')[0]
    .trim();

/**
 * Records a one-off in-app notification and sends a push (comments,
 * bookings, plans…). Never notifies you about your own actions.
 *
 * Likes and follows DON'T come here: they're high-volume, so they're
 * batched into one grouped row each ("Riya and 24 others…") by grouped.js.
 */
async function record({ user, actor, type, reel, booking, plan, text = '' }) {
  if (!user || (actor && String(actor) === String(user))) return;
  await Notification.create({ user, actor, type, reel, booking, plan, text: String(text).slice(0, 200) });
  const who = actor ? (await User.findById(actor).select('name').lean())?.name || 'Someone' : 'TripTape';
  const where = reel ? placeOf((await Reel.findById(reel).select('location').lean())?.location) : '';
  notify(user, {
    title: 'TripTape',
    body: PUSH_TEXT[type](who, text, where ? ` from ${where}` : ''),
    data: {
      type,
      reel: reel ? String(reel) : '',
      booking: booking ? String(booking) : '',
      plan: plan ? String(plan) : '',
    },
  }).catch(() => {});
}

// Like counts worth celebrating. Spaced so they arrive at unpredictable
// moments rather than on a fixed schedule.
const MILESTONES = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const TRENDING = { windowMs: 60 * 60 * 1000, minLikes: 3, cooldownMs: 24 * 60 * 60 * 1000 };

/**
 * Surprise moments for the tape's owner, checked once per batch of likes
 * (see grouped.js): a like milestone ("your Manali tape hit 25 likes") or a
 * burst of likes in the last hour ("taking off 🔥", at most once a day per
 * tape). Both are true facts about their tape, never invented.
 *
 * Milestones are inbox-only: the grouped like push ("Riya and 24 others
 * liked your tape") already buzzes the phone at these moments.
 */
async function celebrateLike(reelId, likes, recentLikes) {
  const reel = await Reel.findById(reelId).select('user location').lean();
  if (!reel) return;
  const where = placeOf(reel.location);
  const tape = where ? `Your ${where} tape` : 'Your tape';

  // A batch can jump past several milestones (3 → 12 likes): celebrate the
  // highest one reached. The upsert makes each milestone happen only once.
  const milestone = MILESTONES.filter((m) => m <= likes).pop();
  if (milestone) {
    const text = milestone === 1 ? `${tape} just got its first like 🎉` : `${tape} hit ${milestone} likes 🎉`;
    const res = await Notification.updateOne(
      { user: reel.user, type: 'milestone', reel: reel._id, text },
      { $setOnInsert: { user: reel.user, type: 'milestone', reel: reel._id, text } },
      { upsert: true }
    );
    if (res.upsertedCount) return; // one celebration per batch is plenty
  }

  if (recentLikes >= TRENDING.minLikes) {
    const since = new Date(Date.now() - TRENDING.cooldownMs);
    if (await Notification.exists({ reel: reel._id, type: 'trending', createdAt: { $gte: since } })) return;
    const text = `${tape} is taking off 🔥 ${recentLikes} likes in the last hour`;
    await Notification.create({ user: reel.user, type: 'trending', reel: reel._id, text });
    notify(reel.user, { title: 'TripTape', body: text, data: { type: 'trending', reel: String(reel._id) } }).catch(
      () => {}
    );
  }
}

/** Fire-and-forget wrapper so a notification problem never breaks the action. */
function recordSafe(n) {
  record(n).catch(() => {});
}

/**
 * The inbox's notifications, newest activity first, one page at a time.
 * Next page: `cursor` = the returned `nextCursor` ("<lastActivityAt>_<id>").
 * Grouped rows (likes/follows) jump back to the top on new activity, so
 * the list is sorted (and paged) by lastActivityAt, not createdAt. A row
 * that jumps up while you scroll isn't shown twice; it's at the top on the
 * next refresh.
 * @returns {{ notifications: Array, nextCursor: string|null }}
 */
async function listPage(userId, { cursor, limit } = {}) {
  const size = pageSize(limit, 30, 100);
  const query = listQuery({ user: userId, ...olderThan(parseCursor(cursor), 'lastActivityAt') });
  const { rows, nextCursor } = await page(query, size, 'lastActivityAt');
  return { notifications: rows, nextCursor };
}

/** Older app builds: the latest 50 (or `limit`), as a plain array. */
async function list(userId, { limit = 50 } = {}) {
  return listQuery({ user: userId }).limit(Math.min(Number(limit) || 50, 100));
}

/** The query both share: sort, fields and lookups. */
function listQuery(filter) {
  return (
    Notification.find(filter)
      // Uses the { user, lastActivityAt } index; _id breaks ties.
      .sort({ lastActivityAt: -1, _id: -1 })
      // Only what the app draws; internal grouping fields stay on the server.
      .select('-groupKey -pushedTier -updatedAt -__v')
      // Each notification stores only ids (who, which tape). The faces and
      // the tape thumbnail are looked up here, ONE query per kind for the
      // whole page (Mongoose batches them with $in on _id). So a new
      // profile photo or thumbnail shows up everywhere without rewriting
      // old notifications.
      .populate('actor', 'name avatar')
      .populate('actors', 'name avatar') // grouped rows: the latest 3 people, newest first
      .populate('reel', 'thumbnailUrl location')
      .populate({
        path: 'booking',
        select: 'trip agency',
        populate: [
          { path: 'trip', select: 'name' },
          { path: 'agency', select: 'name' },
        ],
      })
      .lean()
  );
}

const unreadCount = (userId) => Notification.countDocuments({ user: userId, read: false });
const markAllRead = (userId) => Notification.updateMany({ user: userId, read: false }, { $set: { read: true } });

module.exports = {
  listPage,
  notify,
  processNotifyJob,
  registerDevice,
  unregisterDevice,
  record: recordSafe,
  recordNow: record, // awaited version, for jobs that track what they sent
  celebrateLike: (...a) => celebrateLike(...a).catch(() => {}),
  TRENDING,
  list,
  unreadCount,
  markAllRead,
};
