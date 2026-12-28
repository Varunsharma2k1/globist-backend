/**
 * Shortlist, votes and the final decision. Every write is a single atomic
 * update (unique index for "already shortlisted", $addToSet/$pull guarded by
 * membership for votes), so double taps and retries are naturally safe.
 */
const { HttpError } = require('../../shared/http');
const Trip = require('../trips/trip.model');
const { isPublicTrip } = require('../trips/trips.service');
const { Plan, PlanItem, LIMITS } = require('./plan.models');
const access = require('./plans.access');
const events = require('./plans.events');
const polls = require('./plans.polls');

async function itemIn(plan, itemId) {
  if (!access.isId(itemId)) throw new HttpError(404, 'Not on the shortlist');
  const item = await PlanItem.findOne({ _id: itemId, plan: plan._id });
  if (!item) throw new HttpError(404, 'Not on the shortlist');
  return item;
}

async function addItem(planId, userId, tripId) {
  const plan = await access.planFor(planId, userId);
  if (!access.isId(tripId)) throw new HttpError(400, 'Invalid trip');
  const trip = await Trip.findById(tripId).select('name status').lean();
  if (!trip || !isPublicTrip(trip)) throw new HttpError(404, 'Trip not found');

  const existing = await PlanItem.findOne({ plan: plan._id, trip: trip._id }).lean();
  if (existing) return { item: existing, created: false };
  if ((await PlanItem.countDocuments({ plan: plan._id })) >= LIMITS.itemsPerPlan) {
    throw new HttpError(409, `A plan can shortlist up to ${LIMITS.itemsPerPlan} trips`);
  }
  let item;
  try {
    item = await PlanItem.create({ plan: plan._id, trip: trip._id, addedBy: userId, voters: [userId], voteCount: 1 });
  } catch (err) {
    if (err.code !== 11000) throw err;
    return { item: await PlanItem.findOne({ plan: plan._id, trip: trip._id }).lean(), created: false }; // raced
  }
  await Plan.updateOne({ _id: plan._id }, { $currentDate: { updatedAt: true } });
  events.updated(plan._id, 'item_added');
  events.notifyMembers(plan, userId, 'plan_item_added', `${trip.name} in “${plan.title}”`);
  return { item: item.toObject(), created: true };
}

async function removeItem(planId, userId, itemId) {
  const plan = await access.planFor(planId, userId);
  const item = await itemIn(plan, itemId);
  if (!access.same(item.addedBy, userId) && !access.isAdmin(plan, userId)) {
    throw new HttpError(403, 'Only whoever added it, or a group admin, can remove it');
  }
  if (plan.decided?.item && access.same(plan.decided.item, item._id)) {
    await Plan.updateOne({ _id: plan._id }, { $set: { status: 'planning' }, $unset: { decided: 1 } });
  }
  await item.deleteOne();
  events.updated(plan._id, 'item_removed');
  return { ok: true };
}

/** up=true adds my vote, up=false removes it; both idempotent. */
async function vote(planId, userId, itemId, up) {
  const plan = await access.planFor(planId, userId);
  await itemIn(plan, itemId);
  const filter = up ? { _id: itemId, voters: { $ne: userId } } : { _id: itemId, voters: userId };
  const change = up
    ? { $addToSet: { voters: userId }, $inc: { voteCount: 1 } }
    : { $pull: { voters: userId }, $inc: { voteCount: -1 } };
  const res = await PlanItem.updateOne(filter, change);
  if (res.modifiedCount) events.updated(plan._id, 'vote', { itemId: String(itemId) });
  const item = await PlanItem.findById(itemId).select('voteCount voters').lean();
  return { voteCount: item.voteCount, myVote: item.voters.some((v) => access.same(v, userId)) };
}

/** An admin locks in a trip: everyone gets "It's decided" with a Book now link. */
async function decide(planId, userId, itemId) {
  const plan = await access.adminPlan(planId, userId);
  const item = await itemIn(plan, itemId);
  const trip = await Trip.findById(item.trip).select('name status').lean();
  if (!trip || !isPublicTrip(trip)) throw new HttpError(409, 'That trip is no longer available');
  plan.status = 'decided';
  plan.decided = { item: item._id, trip: trip._id, at: new Date() };
  await plan.save();
  events.updated(plan._id, 'decided');
  events.notifyMembers(plan, userId, 'plan_decided', trip.name);
  await polls.closeOpen(plan._id); // the open vote no longer decides anything
  return { ok: true, decided: plan.decided };
}

async function undecide(planId, userId) {
  const plan = await access.adminPlan(planId, userId);
  await Plan.updateOne({ _id: plan._id }, { $set: { status: 'planning' }, $unset: { decided: 1 } });
  events.updated(plan._id, 'undecided');
  return { ok: true };
}

module.exports = { addItem, removeItem, vote, decide, undecide };
