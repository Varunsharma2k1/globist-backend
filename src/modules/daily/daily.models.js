/**
 * Daily content: "Did you know?" facts and Question of the day.
 *
 * A row with `day` set belongs to that content day only (written by the AI
 * job, or pinned by an admin). A row without `day` is evergreen: it goes
 * into the rotation used whenever a day has nothing of its own.
 */
const mongoose = require('mongoose');

const SOURCES = ['seed', 'admin', 'ai'];

const factSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true }, // the app's fact id
    category: { type: String, required: true, trim: true },
    hook: { type: String, required: true, trim: true }, // one line on the Home card
    title: { type: String, required: true, trim: true },
    place: { type: String, required: true, trim: true },
    where: { type: String, default: '', trim: true }, // state name
    regionKey: { type: String, default: '', trim: true },
    imageUrl: { type: String, default: '' }, // a photo URL, or
    imageKey: { type: String, default: '' }, // one of the photos bundled in the app
    story: [{ type: String }],
    quick: [{ _id: false, label: String, value: String }],
    sourceUrl: { type: String, default: '' }, // where the AI checked it
    day: { type: String, default: null, index: true },
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    source: { type: String, enum: SOURCES, default: 'admin' },
  },
  { timestamps: true }
);

const optionSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    where: { type: String, default: '' },
    regionKey: { type: String, default: '' },
    imageUrl: { type: String, default: '' },
    imageKey: { type: String, default: '' },
  },
  { _id: false }
);

const questionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    question: { type: String, required: true, trim: true },
    options: {
      type: [optionSchema],
      validate: [(o) => o.length >= 2 && o.length <= 4, 'a question needs 2 to 4 options'],
    },
    day: { type: String, default: null, index: true },
    order: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    source: { type: String, enum: SOURCES, default: 'admin' },
  },
  { timestamps: true }
);

// One vote per account per question per day (an evergreen question can come
// round again on a later day, with fresh votes).
const voteSchema = new mongoose.Schema(
  {
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'DailyQuestion', required: true },
    day: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    option: { type: String, required: true },
  },
  { timestamps: true }
);
voteSchema.index({ question: 1, day: 1, user: 1 }, { unique: true });
voteSchema.index({ question: 1, day: 1, option: 1 });

// Question-of-the-day discussion: what travellers say about today's question.
// Per question AND day (an evergreen question gets a fresh thread each time).
// `pick` is the author's vote that day when they posted (null if none).
const commentSchema = new mongoose.Schema(
  {
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'DailyQuestion', required: true },
    day: { type: String, required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, maxlength: 500 },
    pick: { type: String, default: null },
    // People @mentioned in `text` (each notified once). label = the @handle shown.
    mentions: [{ _id: false, user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, label: String }],
    clientId: { type: String, default: null }, // retry-safe posting
  },
  { timestamps: true }
);
commentSchema.index({ question: 1, day: 1, _id: -1 }); // newest-first pages
commentSchema.index({ question: 1, day: 1, pick: 1, _id: -1 }); // "Manali fans" filter
commentSchema.index(
  { user: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } }
);

module.exports = {
  Fact: mongoose.models.DailyFact || mongoose.model('DailyFact', factSchema),
  Question: mongoose.models.DailyQuestion || mongoose.model('DailyQuestion', questionSchema),
  QuestionVote: mongoose.models.DailyQuestionVote || mongoose.model('DailyQuestionVote', voteSchema),
  QuestionComment: mongoose.models.DailyQuestionComment || mongoose.model('DailyQuestionComment', commentSchema),
};
