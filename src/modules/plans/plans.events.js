/**
 * Realtime + notifications for plans. Sockets that opened a plan join the
 * room "plan:<id>" (after a membership check, see chat.socket) and get a
 * small `plan:updated` hint; the app refetches the plan, so events never
 * carry data a removed member shouldn't see.
 */
const chat = require('../chat/chat.service');
const notifications = require('../notifications/notifications.service');
const activity = require('./plans.activity');

const room = (planId) => `plan:${planId}`;

function updated(planId, reason, extra = {}) {
  chat.emitToRoom(room(planId), 'plan:updated', { planId: String(planId), reason, ...extra });
  activity.touchSafe(planId, reason); // My plans inbox: reorder, clear caches, nudge members
}

/** In-app notification + push to every member except the actor. */
function notifyMembers(plan, actorId, type, text) {
  for (const m of plan.members) {
    if (String(m.user) === String(actorId)) continue;
    notifications.record({ user: m.user, actor: actorId, type, plan: plan._id, text });
  }
}

/** A removed member's sockets leave the room at once. */
function removed(plan, userId, byOwner) {
  chat.leaveRoom(userId, room(plan._id));
  activity.touchSafe(plan._id, 'removed', { memberIds: [userId], bump: false }); // drops off their list
  if (byOwner) notifications.record({ user: userId, type: 'plan_removed', plan: plan._id, text: plan.title });
}

module.exports = { room, updated, notifyMembers, removed };
