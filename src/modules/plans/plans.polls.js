/**
 * Timed votes inside a plan. The owner starts one from 2-4 shortlisted trips;
 * members vote (or change their vote) until it ends, or until everyone has
 * voted. Closing is lazy (on read/vote) plus atomic (status 'open' guard), so
 * there's no scheduler to run and a double close is a no-op. The winner
 * becomes the plan's decided trip unless the owner already decided.
 */
const { HttpError } = require('../../shared/http');
const Trip = require('../trips/trip.model');
const { isPublicTrip } = require('../trips/trips.service');
const { Plan, PlanItem, PlanPoll } = require('./plan.models');
const access = require('./plans.access');
const events = require('./plans.events');

const HOURS = [6, 24, 48, 72];
const DEFAULT_QUESTION = 'Which trip should we do?';

/** Largest-remainder percentages that always add up to 100. */
function percents(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return counts.map(() => 0);
  const raw = counts.map((c) => (c * 100) / total);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - out[i], i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) if (left-- > 0) out[i] += 1;
  return out;
}

/** A poll as a member sees it. Percentages only once you've voted (or it closed). */
function shapePoll(poll, viewerId) {
  const mine = poll.votes.find((v) => access.same(v.user, viewerId));
  const reveal = Boolean(mine) || poll.status === 'closed';
  const counts = poll.options.map((o) => poll.votes.filter((v) => access.same(v.option, o._id)).length);
  const pct = percents(counts);
  return {
    id: String(poll._id),
    question: poll.question,
    endsAt: poll.endsAt,
    status: poll.status,
    winner: poll.winner ? String(poll.winner) : null,
    voteCount: poll.votes.length,
    myVote: mine ? String(mine.option) : null,
    options: poll.options.map((o, i) => ({
      id: String(o._id),
      label: o.label,
      tripId: String(o.trip),
      pct: reveal ? pct[i] : null,
    })),
  };
}

/** Closes `poll` once; the winner (most votes, earliest option on a tie) is decided. */
async function close(poll) {
  const counts = poll.options.map((o) => poll.votes.filter((v) => access.same(v.option, o._id)).length);
  const best = Math.max(0, ...counts);
  const win = best > 0 ? poll.options[counts.indexOf(best)] : null;
  const res = await PlanPoll.updateOne(
    { _id: poll._id, status: 'open' },
    { $set: { status: 'closed', closedAt: new Date(), ...(win ? { winner: win._id } : {}) } }
  );
  if (!res.modifiedCount) return;
  if (win && (await PlanItem.exists({ _id: win.item, plan: poll.plan }))) {
    const set = await Plan.updateOne(
      { _id: poll.plan, status: 'planning' },
      { $set: { status: 'decided', decided: { item: win.item, trip: win.trip, at: new Date() } } }
    );
    if (set.modifiedCount) {
      const plan = await Plan.findById(poll.plan).select('members').lean();
      events.notifyMembers(plan, null, 'plan_decided', win.label);
    }
  }
  events.updated(poll.plan, 'poll_closed');
}

/** Closes any of these plans' polls whose time is up. Cheap: indexed, usually empty. */
async function closeExpired(planIds) {
  const due = await PlanPoll.find({ plan: { $in: planIds }, status: 'open', endsAt: { $lte: new Date() } }).lean();
  await Promise.all(due.map(close));
}

/** The plan's open poll, else its latest closed one (for the plan screen). */
async function forPlan(planId, viewerId) {
  await closeExpired([planId]);
  const poll = await PlanPoll.findOne({ plan: planId }).sort({ status: -1, createdAt: -1 }).lean();
  return poll ? shapePoll(poll, viewerId) : null;
}

async function start(planId, userId, body = {}) {
  const plan = await access.ownedPlan(planId, userId);
  if (plan.status !== 'planning') throw new HttpError(409, 'This plan is already decided');
  const ids = [...new Set(Array.isArray(body.itemIds) ? body.itemIds.map(String) : [])];
  if (ids.length < 2 || ids.length > 4 || !ids.every(access.isId)) {
    throw new HttpError(400, 'Pick 2 to 4 shortlisted trips');
  }
  const items = await PlanItem.find({ _id: { $in: ids }, plan: plan._id }).lean();
  const trips = await Trip.find({ _id: { $in: items.map((i) => i.trip) } })
    .select('name status')
    .lean();
  const byId = new Map(trips.filter(isPublicTrip).map((t) => [String(t._id), t]));
  const options = ids
    .map((id) => items.find((i) => String(i._id) === id))
    .filter((i) => i && byId.has(String(i.trip)))
    .map((i) => ({ item: i._id, trip: i.trip, label: byId.get(String(i.trip)).name.slice(0, 80) }));
  if (options.length !== ids.length) throw new HttpError(400, 'Pick 2 to 4 shortlisted trips');

  const hours = HOURS.includes(Number(body.hours)) ? Number(body.hours) : 24;
  const q = typeof body.question === 'string' ? body.question.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  await closeExpired([plan._id]);
  // Checked up front; the unique index still catches two owners racing.
  if (await PlanPoll.exists({ plan: plan._id, status: 'open' })) {
    throw new HttpError(409, 'A vote is already open in this plan');
  }
  let poll;
  try {
    poll = await PlanPoll.create({
      plan: plan._id,
      createdBy: userId,
      question: q || DEFAULT_QUESTION,
      options,
      endsAt: new Date(Date.now() + hours * 3600 * 1000),
    });
  } catch (err) {
    if (err.code === 11000) throw new HttpError(409, 'A vote is already open in this plan');
    throw err;
  }
  events.updated(plan._id, 'poll_opened');
  events.notifyMembers(plan, userId, 'plan_poll', `${poll.question} (${plan.title})`);
  return shapePoll(poll.toObject(), userId);
}

/** Casts or changes my vote. One atomic replace of my entry; closes early once everyone voted. */
async function vote(planId, pollId, userId, optionId) {
  const plan = await access.planFor(planId, userId, { lean: true });
  if (!access.isId(pollId)) throw new HttpError(404, 'Vote not found');
  const poll = await PlanPoll.findOne({ _id: pollId, plan: plan._id }).lean();
  if (!poll) throw new HttpError(404, 'Vote not found');
  if (poll.status === 'open' && poll.endsAt <= new Date()) await close(poll);
  if (poll.status !== 'open' || poll.endsAt <= new Date()) throw new HttpError(409, 'This vote has ended');
  const option = poll.options.find((o) => access.same(o._id, optionId));
  if (!option) throw new HttpError(400, 'Not an option in this vote');

  const me = plan.members.find((m) => access.same(m.user, userId)).user;
  const fresh = await PlanPoll.findOneAndUpdate(
    { _id: poll._id, status: 'open', endsAt: { $gt: new Date() } },
    [
      {
        $set: {
          votes: {
            $concatArrays: [
              { $filter: { input: '$votes', cond: { $ne: ['$$this.user', me] } } },
              [{ user: me, option: option._id }],
            ],
          },
        },
      },
    ],
    // Mongoose 9: a list of stages must be allowed explicitly; return the updated poll.
    { returnDocument: 'after', updatePipeline: true }
  ).lean();
  if (!fresh) throw new HttpError(409, 'This vote has ended');

  const memberIds = new Set(plan.members.map((m) => String(m.user)));
  if ([...memberIds].every((id) => fresh.votes.some((v) => String(v.user) === id))) await close(fresh);
  else events.updated(plan._id, 'poll_vote');
  return shapePoll((await PlanPoll.findById(fresh._id).lean()) || fresh, userId);
}

/** Owner decided by hand: the open vote stops (its result no longer decides anything). */
async function closeOpen(planId) {
  const open = await PlanPoll.findOne({ plan: planId, status: 'open' }).lean();
  if (open) await close(open);
}

module.exports = { start, vote, forPlan, closeExpired, closeOpen, shapePoll, percents };
