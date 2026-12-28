/**
 * Invite links. The token is 24 random bytes (base64url, 192 bits): it is
 * returned once to whoever created it and only its SHA-256 is stored.
 * Links expire after LIMITS.inviteDays, cap their uses, and die with the plan.
 * Joining is atomic: the member cap is enforced inside the same update.
 */
const crypto = require('crypto');
const { HttpError } = require('../../shared/http');
const { publicBase, appLink } = require('../../shared/publicLinks');
const chat = require('../chat/chat.service');
const { Plan, PlanInvite, LIMITS } = require('./plan.models');
const access = require('./plans.access');
const notifications = require('../notifications/notifications.service');
const events = require('./plans.events');

const TOKEN = /^[A-Za-z0-9_-]{32}$/;
const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const DAY = 86400000;

const linksFor = (token, req) => {
  const base = publicBase(req);
  return { appUrl: appLink(`plans/join/${token}`), webUrl: base ? `${base}/j/${token}` : null };
};

async function createInvite(planId, userId, req) {
  const plan = await access.planFor(planId, userId);
  if (!access.allowed(plan, userId, 'addMembers')) throw new HttpError(403, 'Only group admins can add members');
  if (plan.members.length >= LIMITS.members) throw new HttpError(409, 'This plan is full');
  // Keep at most N live links per plan: revoke the oldest beyond that.
  const live = await PlanInvite.find({ plan: plan._id, revoked: false, expiresAt: { $gt: new Date() } })
    .sort({ createdAt: -1 })
    .select('_id')
    .lean();
  const stale = live.slice(LIMITS.activeInvitesPerPlan - 1).map((i) => i._id);
  if (stale.length) await PlanInvite.updateMany({ _id: { $in: stale } }, { $set: { revoked: true } });

  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + LIMITS.inviteDays * DAY);
  await PlanInvite.create({ plan: plan._id, tokenHash: hash(token), createdBy: userId, expiresAt });
  return { token, expiresAt, ...linksFor(token, req) };
}

/** A usable invite and its plan, or a clear reason why not. */
async function resolve(token) {
  if (!TOKEN.test(String(token || ''))) throw new HttpError(404, 'This invite link isn’t valid');
  const invite = await PlanInvite.findOne({ tokenHash: hash(token) });
  if (!invite || invite.revoked) throw new HttpError(404, 'This invite link isn’t valid');
  if (invite.expiresAt <= new Date()) throw new HttpError(410, 'This invite link has expired');
  if (invite.uses >= invite.maxUses) throw new HttpError(410, 'This invite link has been used up');
  const plan = await Plan.findOne({ _id: invite.plan, status: { $ne: 'archived' } }).populate('owner', 'name');
  if (!plan) throw new HttpError(404, 'This plan no longer exists');
  return { invite, plan };
}

/** Just enough to decide whether to join (no member list, no shortlist). */
async function preview(token, viewerId) {
  const { plan, invite } = await resolve(token);
  return {
    title: plan.title,
    region: plan.region?.key ? plan.region : null,
    ownerName: plan.owner?.name || 'A traveller',
    memberCount: plan.members.length,
    full: plan.members.length >= LIMITS.members,
    alreadyMember: viewerId ? access.isMember(plan, viewerId) : false,
    // Joining needs an admin's OK; `requested`: I already asked.
    approval: Boolean(plan.settings?.approveMembers),
    requested: viewerId ? Boolean(plan.requests?.some((r) => access.same(r.user, viewerId))) : false,
    planId: viewerId && access.isMember(plan, viewerId) ? plan._id : undefined,
    expiresAt: invite.expiresAt,
  };
}

async function join(token, user) {
  const { invite, plan } = await resolve(token);
  if (access.isMember(plan, user._id)) return { planId: plan._id, joined: false };
  // Admin approval on: ask, and wait. Asking twice is the same request.
  if (plan.settings?.approveMembers) {
    if (plan.requests?.some((r) => access.same(r.user, user._id))) return { pending: true, joined: false };
    const res = await Plan.updateOne(
      {
        _id: plan._id,
        'requests.user': { $ne: user._id },
        [`requests.${LIMITS.joinRequests - 1}`]: { $exists: false },
      },
      { $push: { requests: { user: user._id } } }
    );
    if (!res.modifiedCount) throw new HttpError(409, 'This group has too many requests waiting. Try again later.');
    events.updated(plan._id, 'requests');
    for (const m of plan.members) {
      if (access.roleOf(plan, m.user) === 'member') continue;
      notifications.record({
        user: m.user,
        actor: user._id,
        type: 'plan_join_request',
        plan: plan._id,
        text: plan.title,
      });
    }
    return { pending: true, joined: false };
  }
  const res = await Plan.updateOne(
    {
      _id: plan._id,
      status: { $ne: 'archived' },
      'members.user': { $ne: user._id },
      [`members.${LIMITS.members - 1}`]: { $exists: false }, // cap, enforced atomically
    },
    { $push: { members: { user: user._id, role: 'member' } } }
  );
  if (!res.modifiedCount) {
    const fresh = await Plan.findById(plan._id).select('members').lean();
    if (fresh && access.isMember(fresh, user._id)) return { planId: plan._id, joined: false };
    throw new HttpError(409, 'This plan is full');
  }
  await Promise.all([
    PlanInvite.updateOne({ _id: invite._id }, { $inc: { uses: 1 } }),
    chat.setGroupMembers(plan._id, { add: user._id }),
  ]);
  events.updated(plan._id, 'member_joined');
  events.notifyMembers(plan, user._id, 'plan_joined', plan.title);
  chat.postSystemSafe(
    plan._id,
    user._id,
    `${String(user.name || 'Someone').split(' ')[0]} joined using the invite link`
  );
  return { planId: plan._id, joined: true };
}

module.exports = { createInvite, preview, join, hash };
