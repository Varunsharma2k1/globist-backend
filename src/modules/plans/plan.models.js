/**
 * Group trip plans: a few friends shortlist trips, vote, chat and decide.
 *
 *   Plan       one group, up to LIMITS.members people, its own group chat
 *   PlanItem   a shortlisted trip; votes are a set of user ids
 *   PlanInvite a link to join; only a SHA-256 of the token is stored, so a
 *              database leak can't be turned into working invite links
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;
const ref = (name, required = true) => ({ type: Schema.Types.ObjectId, ref: name, required });

const LIMITS = {
  members: 12,
  openPlansPerOwner: 10,
  itemsPerPlan: 30,
  activeInvitesPerPlan: 5,
  inviteDays: 7,
  inviteUses: 20,
};

const memberSchema = new Schema(
  {
    user: ref('User'),
    role: { type: String, enum: ['owner', 'member'], default: 'member' },
    joinedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const planSchema = new Schema(
  {
    owner: ref('User'),
    title: { type: String, required: true, trim: true, maxlength: 60 },
    region: { key: String, name: String },
    // What the planner asked for (dates, group size, budget, vibes).
    prefs: {
      from: String,
      to: String,
      people: Number,
      budgetMax: Number,
      vibes: [String],
    },
    members: { type: [memberSchema], default: [] },
    status: { type: String, enum: ['planning', 'decided', 'archived'], default: 'planning' },
    decided: { item: ref('PlanItem', false), trip: ref('Trip', false), at: Date },
    conversation: ref('Conversation', false),
  },
  { timestamps: true }
);
planSchema.index({ 'members.user': 1, status: 1, updatedAt: -1 });
planSchema.index({ owner: 1, status: 1 });

const itemSchema = new Schema(
  {
    plan: ref('Plan'),
    trip: ref('Trip'),
    addedBy: ref('User'),
    voters: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    voteCount: { type: Number, default: 0 },
  },
  { timestamps: true }
);
itemSchema.index({ plan: 1, trip: 1 }, { unique: true }); // a trip is shortlisted once
itemSchema.index({ plan: 1, voteCount: -1, createdAt: 1 });

const inviteSchema = new Schema(
  {
    plan: ref('Plan'),
    tokenHash: { type: String, required: true, unique: true },
    createdBy: ref('User'),
    expiresAt: { type: Date, required: true },
    uses: { type: Number, default: 0 },
    maxUses: { type: Number, default: LIMITS.inviteUses },
    revoked: { type: Boolean, default: false },
  },
  { timestamps: true }
);
inviteSchema.index({ plan: 1, createdAt: -1 });
inviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 24 * 3600 }); // tidy up a day after expiry

module.exports = {
  LIMITS,
  Plan: mongoose.model('Plan', planSchema),
  PlanItem: mongoose.model('PlanItem', itemSchema),
  PlanInvite: mongoose.model('PlanInvite', inviteSchema),
};
