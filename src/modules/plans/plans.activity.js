/**
 * Something happened in a plan (message, vote, member, stage change): bump
 * its inbox order, drop the members' cached My plans list and nudge their
 * open apps with `plan:update` (a hint only, never data: the app refetches
 * through the members-only endpoint).
 *
 * chat.service calls in here for group messages, and this calls chat for the
 * socket fan-out, so chat is required lazily to keep the cycle harmless.
 */
const { cache } = require('../../infra/redis');
const logger = require('../../infra/logger');
const { Plan } = require('./plan.models');

const inboxKey = (userId) => `plans:inbox:v1:${userId}`;

/** Clears cached inbox pages for these users. */
async function forget(userIds) {
  const keys = [...new Set(userIds.map(String))].map(inboxKey);
  if (keys.length) await cache.del(...keys);
}

function nudge(userIds, payload) {
  const chat = require('../chat/chat.service');
  for (const id of new Set(userIds.map(String))) chat.emitToUser(id, 'plan:update', payload);
}

/**
 * @param memberIds  skip the member lookup when the caller already has them
 * @param bump       false = don't move the plan up the inbox (e.g. a read)
 */
async function touch(planId, reason, { memberIds, bump = true } = {}) {
  let ids = memberIds;
  if (bump) {
    const plan = await Plan.findOneAndUpdate(
      { _id: planId },
      { $set: { lastActivityAt: new Date() } },
      { projection: { members: 1 }, new: true }
    ).lean();
    ids = ids || plan?.members.map((m) => m.user) || [];
  } else if (!ids) {
    const plan = await Plan.findById(planId).select('members').lean();
    ids = plan?.members.map((m) => m.user) || [];
  }
  await forget(ids);
  nudge(ids, { planId: String(planId), reason });
}

/** Fire-and-forget form: activity bookkeeping must never fail a request. */
function touchSafe(planId, reason, opts) {
  touch(planId, reason, opts).catch((err) => logger.warn('plan activity failed', { err: err.message }));
}

module.exports = { inboxKey, forget, nudge, touch, touchSafe };
