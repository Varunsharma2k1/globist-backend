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

module.exports = {
  Fact: mongoose.models.DailyFact || mongoose.model('DailyFact', factSchema),
  Question: mongoose.models.DailyQuestion || mongoose.model('DailyQuestion', questionSchema),
  QuestionVote: mongoose.models.DailyQuestionVote || mongoose.model('DailyQuestionVote', voteSchema),
};
