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
const admin = require('./plans.admin');

const USER = 'name avatar';
const TRIP = 'name pricePerPerson occupancyPricing duration photos imageType departures nextSlot agency region status';

/** One plan as a member sees it. */
async function shape(plan, viewerId) {
  const p = plan.toObject ? plan.toObject() : plan;
  const myRole = access.roleOf(p, viewerId);
  const amAdmin = myRole === 'owner' || myRole === 'admin';
  const [members, items, poll, requests] = await Promise.all([
    Plan.populate(p, { path: 'members.user', select: USER }).then((x) => x.members),
    PlanItem.find({ plan: p._id })
      .sort({ voteCount: -1, createdAt: 1 })
      .populate({ path: 'trip', select: TRIP, populate: { path: 'agency', select: 'name rating isVerified' } })
      .populate('addedBy', USER)
      .lean(),
    polls.forPlan(p._id, viewerId),
    // Join requests: admins only.
    amAdmin && p.requests?.length
      ? Plan.populate({ requests: p.requests.map((r) => ({ ...r })) }, { path: 'requests.user', select: USER }).then(
          (x) => x.requests
        )
      : [],
  ]);
  const settings = {
    editInfo: p.settings?.editInfo || 'all',
    sendMessages: p.settings?.sendMessages || 'all',
    addMembers: p.settings?.addMembers || 'all',
    approveMembers: Boolean(p.settings?.approveMembers),
  };
  return {
    _id: p._id,
    title: p.title,
    region: p.region?.key ? p.region : null,
    prefs: p.prefs || null,
    status: p.status,
    decided: p.decided?.item ? p.decided : null,
    conversation: p.conversation,
    description: p.description || '',
    isOwner: access.same(p.owner, viewerId),
    myRole,
    isAdmin: amAdmin,
    settings,
    // What I may do, worked out here so the app never guesses.
    can: {
      editInfo: amAdmin || settings.editInfo === 'all',
      sendMessages: amAdmin || settings.sendMessages === 'all',
      addMembers: amAdmin || settings.addMembers === 'all',
    },
    requests: (requests || [])
      .filter((r) => r.user)
      .map((r) => ({ _id: r.user._id, name: r.user.name, avatar: r.user.avatar, at: r.at })),
    limits: { members: LIMITS.members, items: LIMITS.itemsPerPlan },
    members: members
      .filter((m) => m.user)
      .map((m) => ({
        _id: m.user._id,
        name: m.user.name,
        avatar: m.user.avatar,
        role: access.same(m.user._id, p.owner) ? 'owner' : m.role === 'admin' ? 'admin' : 'member',
      })),
    items: items
      .filter((i) => i.trip && isPublicTrip(i.trip))
      // voterIds: members only see this, and only for members (faces on the vote).
      .map(({ voters, ...i }) => ({
        ...i,
        myVote: voters.some((v) => access.same(v, viewerId)),
        voterIds: voters.map(String),
      })),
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

/** Name, description and trip prefs: everyone, or admins only (settings.editInfo). */
async function update(planId, userId, body = {}) {
  const plan = await access.planFor(planId, userId);
  if (!access.allowed(plan, userId, 'editInfo')) throw new HttpError(403, 'Only group admins can edit the group info');
  const oldTitle = plan.title;
  const oldDescription = plan.description || '';
  if (body.title !== undefined) plan.title = access.cleanTitle(body.title);
  if (body.description !== undefined) plan.description = access.cleanDescription(body.description);
  if (body.prefs !== undefined) plan.prefs = access.cleanPrefs(body.prefs);
  await plan.save();
  if (plan.title !== oldTitle) {
    await chat.setGroupMembers(plan._id, { title: plan.title });
    await admin.notice(plan, userId, { text: (n) => `${n(userId)} changed the group name to “${plan.title}”` });
  }
  if ((plan.description || '') !== oldDescription) {
    await admin.notice(plan, userId, { text: (n) => `${n(userId)} changed the group description` });
  }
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

/** Takes `memberId` out of the plan and its chat. */
async function dropMember(plan, memberId) {
  const res = await Plan.updateOne({ _id: plan._id }, { $pull: { members: { user: memberId } } });
  if (!res.modifiedCount) throw new HttpError(404, 'Not a member');
  await Promise.all([
    chat.setGroupMembers(plan._id, { remove: memberId }),
    PlanItem.updateMany({ plan: plan._id, voters: memberId }, { $pull: { voters: memberId }, $inc: { voteCount: -1 } }),
    PlanPoll.updateMany({ plan: plan._id, status: 'open' }, { $pull: { votes: { user: memberId } } }),
  ]);
}

/**
 * Leave the group. The creator can leave too, as long as someone stays: the
 * group passes to the longest-standing admin (or member), like WhatsApp.
 */
async function leave(planId, userId) {
  const plan = await access.planFor(planId, userId);
  if (access.isOwner(plan, userId)) {
    const next = await admin.handOver(plan, userId);
    if (!next) throw new HttpError(400, 'You’re the only one in this group. Delete the group instead.');
  }
  await dropMember(plan, userId);
  events.removed(plan, userId, false);
  events.updated(plan._id, 'member_left');
  await admin.notice(plan, userId, { text: (n) => `${n(userId)} left` });
  return { ok: true };
}

/** An admin removes someone (anyone but the group's creator). */
async function removeMember(planId, actorId, memberId) {
  if (!access.isId(memberId)) throw new HttpError(404, 'Not a member');
  const plan = await access.adminPlan(planId, actorId);
  if (access.isOwner(plan, memberId)) throw new HttpError(403, 'The group’s creator can’t be removed');
  if (access.same(actorId, memberId)) throw new HttpError(400, 'Use Exit group to leave');
  await dropMember(plan, memberId);
  events.removed(plan, memberId, true);
  events.updated(plan._id, 'member_removed');
  await admin.notice(plan, actorId, { ids: [memberId], text: (n) => `${n(actorId)} removed ${n(memberId)}` });
  return { ok: true };
}

module.exports = { shape, list, create, get, update, archive, leave, removeMember };
