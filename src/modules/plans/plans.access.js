/**
 * Who may do what to a plan, plus input cleaning. Non-members get a 404 (not
 * 403) so plan ids can't be probed for existence.
 */
const mongoose = require('mongoose');
const { HttpError } = require('../../shared/http');
const { Plan } = require('./plan.models');

const isId = (v) => typeof v === 'string' && mongoose.isValidObjectId(v);
const same = (a, b) => String(a) === String(b);

const isMember = (plan, userId) => plan.members.some((m) => same(m.user, userId));
const isOwner = (plan, userId) => same(plan.owner, userId);

/** The plan if `userId` belongs to it (archived plans are gone for everyone). */
async function planFor(planId, userId, { lean = false } = {}) {
  if (!isId(planId)) throw new HttpError(404, 'Plan not found');
  const q = Plan.findOne({ _id: planId, status: { $ne: 'archived' } });
  const plan = lean ? await q.lean() : await q;
  if (!plan || !isMember(plan, userId)) throw new HttpError(404, 'Plan not found');
  return plan;
}

async function ownedPlan(planId, userId) {
  const plan = await planFor(planId, userId);
  if (!isOwner(plan, userId)) throw new HttpError(403, 'Only the plan owner can do that');
  return plan;
}

function cleanTitle(v) {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!t) throw new HttpError(400, 'Give the plan a name');
  if (t.length > 60) throw new HttpError(400, 'Plan name must be under 60 characters');
  return t;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VIBE = /^[a-z]{2,20}$/;

/** Planner prefs: shape-checked and bounded; unknown keys dropped. */
function cleanPrefs(p) {
  if (!p || typeof p !== 'object') return undefined;
  const num = (v, min, max) =>
    Number.isFinite(Number(v)) ? Math.min(Math.max(Math.round(Number(v)), min), max) : undefined;
  return {
    from: DATE.test(p.from) ? p.from : undefined,
    to: DATE.test(p.to) ? p.to : undefined,
    people: num(p.people, 1, 20),
    budgetMax: num(p.budgetMax, 0, 1000000),
    vibes: Array.isArray(p.vibes) ? p.vibes.filter((v) => VIBE.test(v)).slice(0, 6) : [],
  };
}

function cleanRegion(r) {
  if (!r || typeof r !== 'object') return undefined;
  const key = typeof r.key === 'string' && /^[a-z0-9-]{1,60}$/.test(r.key) ? r.key : undefined;
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 60) : undefined;
  return key && name ? { key, name } : undefined;
}

module.exports = { isId, same, isMember, isOwner, planFor, ownedPlan, cleanTitle, cleanPrefs, cleanRegion };
