/**
 * Daily content: "Did you know?" facts.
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

module.exports = {
  Fact: mongoose.models.DailyFact || mongoose.model('DailyFact', factSchema),
};
