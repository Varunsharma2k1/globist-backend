/**
 * Plans: create, list, read, rename, archive, leave and remove members.
 * Shortlist/votes live in plans.items.js, invites in plans.invites.js.
 */
const { HttpError } = require('../../shared/http');
const Trip = require('../trips/trip.model');
const { isPublicTrip } = require('../trips/trips.service');
const chat = require('../chat/chat.service');
const { Plan, PlanItem, PlanInvite, PlanPoll, LIMITS } = require('./plan.models');
const access = require('./plans.access');
const events = require('./plans.events');
const polls = require('./plans.polls');

const USER = 'name avatar';
const TRIP = 'name pricePerPerson occupancyPricing duration photos imageType departures nextSlot agency region status';

/** One plan as a member sees it. */
async function shape(plan, viewerId) {
  const p = plan.toObject ? plan.toObject() : plan;
  const [members, items, poll] = await Promise.all([
    Plan.populate(p, { path: 'members.user', select: USER }).then((x) => x.members),
    PlanItem.find({ plan: p._id })
      .sort({ voteCount: -1, createdAt: 1 })
      .populate({ path: 'trip', select: TRIP, populate: { path: 'agency', select: 'name rating isVerified' } })
      .populate('addedBy', USER)
      .lean(),
    polls.forPlan(p._id, viewerId),
  ]);
  return {
    _id: p._id,
    title: p.title,
    region: p.region?.key ? p.region : null,
    prefs: p.prefs || null,
    status: p.status,
    decided: p.decided?.item ? p.decided : null,
    conversation: p.conversation,
    isOwner: access.same(p.owner, viewerId),
    limits: { members: LIMITS.members, items: LIMITS.itemsPerPlan },
    members: members
      .filter((m) => m.user)
      .map((m) => ({ _id: m.user._id, name: m.user.name, avatar: m.user.avatar, role: m.role })),
    items: items
      .filter((i) => i.trip && isPublicTrip(i.trip))
      .map(({ voters, ...i }) => ({ ...i, myVote: voters.some((v) => access.same(v, viewerId)) })),
    poll,
    updatedAt: p.updatedAt,
  };
}

async function list(userId) {
  const plans = await Plan.find({ 'members.user': userId, status: { $ne: 'archived' } })
    .sort({ updatedAt: -1 })
    .limit(50)
    .select('title region status members decided updatedAt')
    .lean();
  const counts = await PlanItem.aggregate([
    { $match: { plan: { $in: plans.map((p) => p._id) } } },
    { $group: { _id: '$plan', n: { $sum: 1 } } },
  ]);
  const n = new Map(counts.map((c) => [String(c._id), c.n]));
  return plans.map((p) => ({
    _id: p._id,
    title: p.title,
    region: p.region?.key ? p.region : null,
    status: p.status,
    memberCount: p.members.length,
    itemCount: n.get(String(p._id)) || 0,
    updatedAt: p.updatedAt,
  }));
}

async function create(user, body = {}) {
  const open = await Plan.countDocuments({ owner: user._id, status: { $ne: 'archived' } });
  if (open >= LIMITS.openPlansPerOwner) {
    throw new HttpError(409, `You can have ${LIMITS.openPlansPerOwner} open plans. Archive one first.`);
  }
  let trip = null;
  if (body.tripId) {
    if (!access.isId(body.tripId)) throw new HttpError(400, 'Invalid trip');
    trip = await Trip.findById(body.tripId).select('status').lean();
    if (!trip || !isPublicTrip(trip)) throw new HttpError(404, 'Trip not found');
  }
  const plan = await Plan.create({
    owner: user._id,
    title: access.cleanTitle(body.title),
    region: access.cleanRegion(body.region),
    prefs: access.cleanPrefs(body.prefs),
    members: [{ user: user._id, role: 'owner' }],
  });
  plan.conversation = await chat.ensureGroupConversation(plan._id, plan.title, [user._id]);
  await plan.save();
  if (trip)
    await PlanItem.create({ plan: plan._id, trip: trip._id, addedBy: user._id, voters: [user._id], voteCount: 1 });
  return shape(plan, user._id);
}

const get = async (planId, userId) => shape(await access.planFor(planId, userId), userId);

async function update(planId, userId, body = {}) {
  const plan = await access.ownedPlan(planId, userId);
  if (body.title !== undefined) plan.title = access.cleanTitle(body.title);
  if (body.prefs !== undefined) plan.prefs = access.cleanPrefs(body.prefs);
  await plan.save();
  if (body.title !== undefined) await chat.setGroupMembers(plan._id, { title: plan.title });
  events.updated(plan._id, 'renamed');
  return shape(plan, userId);
}

/** Owner archives: hidden for everyone, invites stop working. */
async function archive(planId, userId) {
  const plan = await access.ownedPlan(planId, userId);
  plan.status = 'archived';
  await plan.save();
  await PlanInvite.updateMany({ plan: plan._id }, { $set: { revoked: true } });
  events.updated(plan._id, 'archived');
  return { ok: true };
}

/** Takes `memberId` out of the plan and its chat. Owner can't be removed. */
async function dropMember(plan, memberId) {
  if (access.same(plan.owner, memberId)) throw new HttpError(400, 'The owner can’t leave; archive the plan instead');
  const res = await Plan.updateOne({ _id: plan._id }, { $pull: { members: { user: memberId } } });
  if (!res.modifiedCount) throw new HttpError(404, 'Not a member');
  await Promise.all([
    chat.setGroupMembers(plan._id, { remove: memberId }),
    PlanItem.updateMany({ plan: plan._id, voters: memberId }, { $pull: { voters: memberId }, $inc: { voteCount: -1 } }),
    PlanPoll.updateMany({ plan: plan._id, status: 'open' }, { $pull: { votes: { user: memberId } } }),
  ]);
}

async function leave(planId, userId) {
  const plan = await access.planFor(planId, userId);
  await dropMember(plan, userId);
  events.removed(plan, userId, false);
  events.updated(plan._id, 'member_left');
  return { ok: true };
}

async function removeMember(planId, ownerId, memberId) {
  if (!access.isId(memberId)) throw new HttpError(404, 'Not a member');
  const plan = await access.ownedPlan(planId, ownerId);
  await dropMember(plan, memberId);
  events.removed(plan, memberId, true);
  events.updated(plan._id, 'member_left');
  return { ok: true };
}

module.exports = { shape, list, create, get, update, archive, leave, removeMember };
