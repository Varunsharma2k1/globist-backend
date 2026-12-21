/**
 * GET /api/plans/mine: the My plans inbox. One aggregation over my plans
 * (index members.user + status + lastActivityAt) joins each plan's chat, its
 * shortlist, open vote and cover photo; one more query checks bookings.
 * The first page is cached per user (45 s) and cleared by plans.activity on
 * any message, vote, member or stage change.
 *
 * Stage: idea (nothing shortlisted) -> places -> vote (open poll) ->
 * book (decided) -> go (decided and a member booked it, or the date came).
 */
const mongoose = require('mongoose');
const { remember } = require('../../infra/redis');
const Booking = require('../booking/booking.model');
const Conversation = require('../chat/conversation.model');
const Trip = require('../trips/trip.model');
const User = require('../users/user.model');
const { Plan, PlanItem, PlanPoll } = require('./plan.models');
const polls = require('./plans.polls');
const { inboxKey } = require('./plans.activity');

const TTL = 45;
const MAX = 30;
const LIVE = { status: { $ne: 'archived' } };

// Plans made before lastActivityAt existed: copy updatedAt once per process.
let backfill;
const ensureBackfill = () =>
  (backfill ||= Plan.updateMany(
    { lastActivityAt: { $exists: false } },
    [{ $set: { lastActivityAt: '$updatedAt' } }],
    { updatePipeline: true } // Mongoose 9: a list of stages must be allowed explicitly
  ).catch(() => (backfill = null)));

const encode = (p) => Buffer.from(`${p.lastActivityAt.toISOString()}_${p._id}`).toString('base64url');
function decode(cursor) {
  const [at, id] = Buffer.from(String(cursor || ''), 'base64url')
    .toString()
    .split('_');
  return at && mongoose.isValidObjectId(id) && !Number.isNaN(Date.parse(at))
    ? { at: new Date(at), id: new mongoose.Types.ObjectId(id) }
    : null;
}

const today = () => new Date().toISOString().slice(0, 10);

function stageOf(p, booked) {
  if (p.decided?.trip) {
    const dated = p.prefs?.from && p.prefs.from <= today();
    return booked || dated ? 'go' : 'book';
  }
  if (p.poll) return 'vote';
  return p.itemCount > 0 ? 'places' : 'idea';
}

async function page(userId, { cursor, limit }) {
  const uid = new mongoose.Types.ObjectId(String(userId));
  const c = decode(cursor);
  const rows = await Plan.aggregate([
    {
      $match: {
        'members.user': uid,
        ...LIVE,
        ...(c ? { $or: [{ lastActivityAt: { $lt: c.at } }, { lastActivityAt: c.at, _id: { $lt: c.id } }] } : {}),
      },
    },
    { $sort: { lastActivityAt: -1, _id: -1 } },
    { $limit: limit + 1 },
    { $lookup: { from: Conversation.collection.name, localField: 'conversation', foreignField: '_id', as: 'conv' } },
    {
      $lookup: {
        from: PlanItem.collection.name,
        let: { p: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$plan', '$$p'] } } },
          { $sort: { voteCount: -1, createdAt: 1 } },
          { $project: { trip: 1 } },
        ],
        as: 'items',
      },
    },
    {
      $lookup: {
        from: PlanPoll.collection.name,
        let: { p: '$_id' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$plan', '$$p'] }, { $eq: ['$status', 'open'] }] } } },
          { $project: { _id: 1 } },
        ],
        as: 'polls',
      },
    },
    {
      $project: {
        title: 1,
        prefs: 1,
        decided: 1,
        lastActivityAt: 1,
        memberIds: '$members.user',
        conversation: 1,
        conv: { $first: '$conv' },
        itemCount: { $size: '$items' },
        coverTrip: { $ifNull: ['$decided.trip', { $first: '$items.trip' }] },
        poll: { $first: '$polls._id' },
      },
    },
  ]);
  const more = rows.length > limit;
  const plans = rows.slice(0, limit);

  const senders = plans.map((p) => p.conv?.lastMessage?.sender).filter(Boolean);
  const decided = plans.filter((p) => p.decided?.trip);
  const [trips, users, bookings] = await Promise.all([
    Trip.find({ _id: { $in: plans.map((p) => p.coverTrip).filter(Boolean) } })
      .select('photos')
      .lean(),
    User.find({ _id: { $in: senders } })
      .select('name')
      .lean(),
    decided.length
      ? Booking.find({
          trip: { $in: decided.map((p) => p.decided.trip) },
          user: { $in: [...new Set(decided.flatMap((p) => p.memberIds.map(String)))] },
          status: { $in: ['confirmed', 'completed'] },
        })
          .select('trip user')
          .lean()
      : [],
  ]);
  const photo = new Map(trips.map((t) => [String(t._id), t.photos?.[0] || null]));
  const name = new Map(users.map((u) => [String(u._id), (u.name || 'Someone').split(' ')[0]]));
  const isBooked = (p) =>
    bookings.some(
      (b) => String(b.trip) === String(p.decided.trip) && p.memberIds.some((m) => String(m) === String(b.user))
    );

  return {
    nextCursor: more ? encode(plans[plans.length - 1]) : null,
    plans: plans.map((p) => {
      const lm = p.conv?.lastMessage;
      return {
        id: String(p._id),
        name: p.title,
        coverUrl: p.coverTrip ? photo.get(String(p.coverTrip)) || null : null,
        memberCount: p.memberIds.length,
        stage: stageOf(p, p.decided?.trip && isBooked(p)),
        conversationId: p.conversation ? String(p.conversation) : null,
        lastActivityAt: p.lastActivityAt,
        lastMessage: lm?.text
          ? {
              senderName: name.get(String(lm.sender)) || 'Someone',
              isMe: String(lm.sender) === String(uid),
              text: lm.text.slice(0, 140),
              kind: 'text',
              at: lm.createdAt,
            }
          : null,
        unread: Number(p.conv?.unread?.[String(uid)]) || 0,
      };
    }),
  };
}

/** Totals across all my plans (not just this page): unread, the vote to nudge, the solo plan. */
async function summary(userId) {
  const all = await Plan.find({ 'members.user': userId, ...LIVE })
    .select('title conversation members.user lastActivityAt')
    .sort({ lastActivityAt: -1 })
    .limit(200)
    .lean();
  const ids = all.map((p) => p._id);
  await polls.closeExpired(ids);
  const [convs, open] = await Promise.all([
    Conversation.find({ _id: { $in: all.map((p) => p.conversation).filter(Boolean) } }, 'unread').lean(),
    PlanPoll.findOne({ plan: { $in: ids }, status: 'open', endsAt: { $gt: new Date() }, 'votes.user': { $ne: userId } })
      .sort({ endsAt: 1 })
      .lean(),
  ]);
  const solo = all.find((p) => p.members.length === 1);
  const plan = open && all.find((p) => String(p._id) === String(open.plan));
  return {
    unreadTotal: convs.reduce((n, c) => n + (Number(c.unread?.[String(userId)]) || 0), 0),
    soloPlanId: solo ? String(solo._id) : null,
    livePoll: plan
      ? {
          planId: String(plan._id),
          planName: plan.title,
          pollId: String(open._id),
          ...pick(polls.shapePoll(open, userId)),
        }
      : null,
  };
}
const pick = ({ question, endsAt, options, myVote }) => ({ question, endsAt, options, myVote });

async function mine(userId, query = {}) {
  await ensureBackfill();
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), MAX);
  if (query.cursor) return page(userId, { cursor: query.cursor, limit });
  const build = async () => ({ ...(await summary(userId)), ...(await page(userId, { limit })) });
  return limit === 20 ? remember(inboxKey(userId), TTL, build) : build();
}

module.exports = { mine, stageOf };
