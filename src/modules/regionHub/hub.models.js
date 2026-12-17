/**
 * Hub content, keyed by region key ("himachal-pradesh"). Editorial
 * data (like the gazetteer), not user data: upserted at startup from
 * hubContent/*.js by a stable `slug`, so edits ship with a deploy and the
 * collection can later be managed from an admin tool.
 */
const mongoose = require('mongoose');

const { Schema } = mongoose;

// "Happening now" (weather, events, road status) and "Don't miss" (gems,
// food, experiences, stays). Dated items drop out once `endsAt` passes.
const hubItemSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    region: { type: String, required: true }, // region key
    section: { type: String, enum: ['happening', 'dontMiss'], required: true },
    kind: {
      type: String,
      enum: ['weather', 'event', 'road', 'gem', 'food', 'experience', 'stay'],
      required: true,
    },
    title: { type: String, required: true, maxlength: 120 },
    meta: { type: String, default: '', maxlength: 160 }, // one line under the title
    body: { type: String, default: '', maxlength: 2000 }, // detail sheet text
    place: { type: String, default: '' }, // spot key, links to a Spot page
    // When it shows: a date window (one-off events) and/or recurring months (1-12).
    startsAt: Date,
    endsAt: Date,
    months: [{ type: Number, min: 1, max: 12 }],
    priority: { type: Number, default: 0 }, // higher shows first
    active: { type: Boolean, default: true },
    // 'news' = fetched live by the hub news job (Claude + web search). Every
    // news item carries the page it came from; curated rows are retired.
    source: { type: String, enum: ['curated', 'news'], default: 'curated' },
    sourceUrl: { type: String, default: '', maxlength: 600 },
    sourceName: { type: String, default: '', maxlength: 80 },
    reportedAt: Date, // when the source says it happened / was published
  },
  { timestamps: true }
);
hubItemSchema.index({ region: 1, section: 1, active: 1, priority: -1 });

// A named spot inside a region ("Spiti Valley"), matched to tapes and trips
// by the place names it covers.
const spotSchema = new Schema(
  {
    key: { type: String, required: true, unique: true }, // "spiti-valley"
    region: { type: String, required: true, index: true },
    name: { type: String, required: true },
    places: [{ type: String }], // lowercase place heads: ["spiti", "kaza", "chandratal"]
    imageUrl: { type: String, default: '' },
    imageCredit: { type: String, default: '' }, // "Author · CC BY-SA 4.0"
    blurb: { type: String, default: '' },
    // "Top things" on the spot page: [{ name: 'Key Monastery', note: 'one line' }].
    highlights: [{ _id: false, name: String, note: String }],
    rank: { type: Number, default: 99 }, // curated fallback order until data takes over
    // 'news' = found by the hub news job for states without curated spots.
    source: { type: String, enum: ['curated', 'news'], default: 'curated' },
    sourceUrl: { type: String, default: '' },
  },
  { timestamps: true }
);

// Month-based season label per region ("Snow season · Best till March").
const seasonSchema = new Schema({
  slug: { type: String, required: true, unique: true },
  region: { type: String, required: true, index: true },
  months: [{ type: Number, min: 1, max: 12 }],
  icon: { type: String, default: '' },
  label: { type: String, required: true, maxlength: 60 },
});

module.exports = {
  HubItem: mongoose.model('HubItem', hubItemSchema),
  Spot: mongoose.model('Spot', spotSchema),
  Season: mongoose.model('Season', seasonSchema),
};
