/**
 * Group admin, WhatsApp-style. Every plan's group has:
 *   owner  made the group; an admin nobody can remove or dismiss
 *   admin  can manage people and settings
 *   member
 *
 * Admins can make or dismiss admins, remove people, reset the invite link,
 * approve join requests, and change the group's settings:
 *   editInfo       who can change the name and description   ('all' | 'admins')
 *   sendMessages   who can send messages in the group chat   ('all' | 'admins')
 *   addMembers     who can share invite links                 ('all' | 'admins')
 *   approveMembers joins via link wait for an admin's OK     (true | false)
 *
 * Changes that matter to everyone leave a notice in the group chat
 * ("Riya made Aman an admin"), like WhatsApp.
 */
const { HttpError } = require('../../shared/http');
const User = require('../users/user.model');
const chat = require('../chat/chat.service');
const { Plan, PlanInvite, LIMITS, WHO } = require('./plan.models');
const access = require('./plans.access');
const events = require('./plans.events');

/** First names for notices: Map(id -> name). */
async function namesOf(ids) {
  const users = await User.find({ _id: { $in: ids } })
    .select('name')
    .lean();
  return new Map(users.map((u) => [String(u._id), String(u.name || 'Someone').split(' ')[0]]));
}
async function notice(plan, actorId, write) {
  const names = await namesOf([actorId, ...(write.ids || [])]);
  const n = (id) => names.get(String(id)) || 'Someone';
  chat.postSystemSafe(plan._id, actorId, write.text(n));
}

function memberOf(plan, userId) {
  if (!access.isId(String(userId))) throw new HttpError(404, 'Not a member');
  const m = plan.members.find((x) => access.same(x.user, userId));
  if (!m) throw new HttpError(404, 'Not a member');
  return m;
}

/** Make `memberId` a group admin. */
async function makeAdmin(planId, actorId, memberId) {
  const plan = await access.adminPlan(planId, actorId);
  const m = memberOf(plan, memberId);
  if (access.roleOf(plan, memberId) !== 'member') return { ok: true }; // already one
  await Plan.updateOne({ _id: plan._id, 'members.user': m.user }, { $set: { 'members.$.role': 'admin' } });
  events.updated(plan._id, 'roles');
  await notice(plan, actorId, { ids: [memberId], text: (n) => `${n(actorId)} made ${n(memberId)} an admin` });
  return { ok: true };
}

/** Dismiss an admin (never the group's creator). Admins may step down themselves. */
async function dismissAdmin(planId, actorId, memberId) {
  const plan = await access.adminPlan(planId, actorId);
  const m = memberOf(plan, memberId);
  const role = access.roleOf(plan, memberId);
  if (role === 'owner') throw new HttpError(403, 'The group’s creator is always an admin');
  if (role !== 'admin') return { ok: true };
  await Plan.updateOne({ _id: plan._id, 'members.user': m.user }, { $set: { 'members.$.role': 'member' } });
  events.updated(plan._id, 'roles');
  await notice(plan, actorId, {
    ids: [memberId],
    text: (n) =>
      access.same(actorId, memberId)
        ? `${n(actorId)} is no longer an admin`
        : `${n(actorId)} dismissed ${n(memberId)} as admin`,
  });
  return { ok: true };
}

const SETTING_TEXT = {
  sendMessages: {
    admins: 'changed this group so only admins can send messages',
    all: 'changed this group so all members can send messages',
  },
  editInfo: {
    admins: 'changed this group so only admins can edit the group info',
    all: 'changed this group so all members can edit the group info',
  },
  addMembers: {
    admins: 'changed this group so only admins can add members',
    all: 'changed this group so all members can add members',
  },
};

/** Change the group's settings (admins). Only the keys given change. */
async function updateSettings(planId, actorId, body = {}) {
  const plan = await access.adminPlan(planId, actorId);
  const set = {};
  const changed = [];
  for (const key of ['editInfo', 'sendMessages', 'addMembers']) {
    if (body[key] === undefined) continue;
    if (!WHO.includes(body[key])) throw new HttpError(400, `${key} must be "all" or "admins"`);
    if ((plan.settings?.[key] || 'all') !== body[key]) {
      set[`settings.${key}`] = body[key];
      changed.push([key, body[key]]);
    }
  }
  if (body.approveMembers !== undefined) {
    if (typeof body.approveMembers !== 'boolean') throw new HttpError(400, 'approveMembers must be true or false');
    if (Boolean(plan.settings?.approveMembers) !== body.approveMembers) {
      set['settings.approveMembers'] = body.approveMembers;
      changed.push(['approveMembers', body.approveMembers]);
    }
  }
  if (!changed.length) return { ok: true, settings: plan.settings };
  // Turning approval off: nobody stays stuck waiting.
  const update = { $set: set };
  if (body.approveMembers === false) update.$set.requests = [];
  const fresh = await Plan.findByIdAndUpdate(plan._id, update, { returnDocument: 'after' }).select('settings').lean();
  events.updated(plan._id, 'settings');
  for (const [key, value] of changed) {
    const words =
      key === 'approveMembers'
        ? value
          ? 'turned on admin approval to join this group'
          : 'turned off admin approval to join this group'
        : SETTING_TEXT[key][value];
    await notice(plan, actorId, { text: (n) => `${n(actorId)} ${words}` });
  }
  return { ok: true, settings: fresh.settings };
}

/** Every invite link stops working (admins). New ones can be made at once. */
async function resetInvites(planId, actorId) {
  const plan = await access.adminPlan(planId, actorId);
  const res = await PlanInvite.updateMany({ plan: plan._id, revoked: false }, { $set: { revoked: true } });
  return { ok: true, revoked: res.modifiedCount };
}

/** Let someone who asked to join in (admins). */
async function approveRequest(planId, actorId, userId) {
  const plan = await access.adminPlan(planId, actorId);
  if (!access.isId(String(userId))) throw new HttpError(404, 'No such request');
  if (!plan.requests?.some((r) => access.same(r.user, userId))) throw new HttpError(404, 'No such request');
  const res = await Plan.updateOne(
    {
      _id: plan._id,
      'members.user': { $ne: userId },
      [`members.${LIMITS.members - 1}`]: { $exists: false }, // cap, enforced atomically
    },
    { $push: { members: { user: userId, role: 'member' } }, $pull: { requests: { user: userId } } }
  );
  if (!res.modifiedCount) {
    const fresh = await Plan.findById(plan._id).select('members').lean();
    if (fresh && access.isMember(fresh, userId)) {
      await Plan.updateOne({ _id: plan._id }, { $pull: { requests: { user: userId } } });
      return { ok: true };
    }
    throw new HttpError(409, 'This plan is full');
  }
  await chat.setGroupMembers(plan._id, { add: userId });
  events.updated(plan._id, 'member_joined');
  events.notifyMembers(plan, actorId, 'plan_joined', plan.title);
  await notice(plan, actorId, { ids: [userId], text: (n) => `${n(actorId)} added ${n(userId)}` });
  return { ok: true };
}

/** Turn a join request down (admins). Quietly: they just aren't let in. */
async function declineRequest(planId, actorId, userId) {
  const plan = await access.adminPlan(planId, actorId);
  if (!access.isId(String(userId))) throw new HttpError(404, 'No such request');
  await Plan.updateOne({ _id: plan._id }, { $pull: { requests: { user: userId } } });
  events.updated(plan._id, 'requests');
  return { ok: true };
}

/**
 * The creator is leaving: hand the group to the longest-standing admin, or
 * else the longest-standing member (WhatsApp does the same). Returns the
 * new owner's id, or null when nobody else is left.
 */
async function handOver(plan, leavingId) {
  const others = plan.members.filter((m) => !access.same(m.user, leavingId));
  if (!others.length) return null;
  const byAge = (a, b) => new Date(a.joinedAt) - new Date(b.joinedAt);
  const next = [...others.filter((m) => m.role === 'admin')].sort(byAge)[0] || [...others].sort(byAge)[0];
  await Plan.updateOne(
    { _id: plan._id, 'members.user': next.user },
    { $set: { owner: next.user, 'members.$.role': 'owner' } }
  );
  return next.user;
}

module.exports = {
  makeAdmin,
  dismissAdmin,
  updateSettings,
  resetInvites,
  approveRequest,
  declineRequest,
  handOver,
  notice,
};
