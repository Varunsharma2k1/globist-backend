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
    // Last message, vote, member or stage change: the My plans inbox order.
    lastActivityAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
planSchema.index({ 'members.user': 1, status: 1, updatedAt: -1 });
planSchema.index({ 'members.user': 1, status: 1, lastActivityAt: -1, _id: -1 });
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

/**
 * A timed vote between 2-4 shortlisted trips. One open poll per plan (partial
 * unique index). `votes` holds one entry per member (<= LIMITS.members), so a
 * re-vote is a single atomic replace. When it closes, the winner becomes the
 * plan's decided trip.
 */
const pollSchema = new Schema(
  {
    plan: ref('Plan'),
    createdBy: ref('User'),
    question: { type: String, required: true, trim: true, maxlength: 80 },
    options: [
      {
        item: ref('PlanItem'),
        trip: ref('Trip'),
        label: { type: String, required: true, maxlength: 80 },
      },
    ],
    votes: [{ _id: false, user: ref('User'), option: { type: Schema.Types.ObjectId, required: true } }],
    endsAt: { type: Date, required: true },
    status: { type: String, enum: ['open', 'closed'], default: 'open' },
    winner: { type: Schema.Types.ObjectId }, // option id
    closedAt: Date,
  },
  { timestamps: true }
);
pollSchema.index({ plan: 1, status: 1 });
pollSchema.index({ plan: 1 }, { unique: true, partialFilterExpression: { status: 'open' }, name: 'one_open_poll' });
pollSchema.index({ status: 1, endsAt: 1 });

module.exports = {
  LIMITS,
  PlanPoll: mongoose.model('PlanPoll', pollSchema),
  Plan: mongoose.model('Plan', planSchema),
  PlanItem: mongoose.model('PlanItem', itemSchema),
  PlanInvite: mongoose.model('PlanInvite', inviteSchema),
};
