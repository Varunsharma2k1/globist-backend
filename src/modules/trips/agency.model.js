const mongoose = require('mongoose');

const agencySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    location: { type: String, default: '' },
    region: { type: mongoose.Schema.Types.ObjectId, ref: 'Region' },
    categories: [{ type: String }],
    rating: { type: Number, default: 0, min: 0, max: 5 },
    reviewCount: { type: Number, default: 0 },
    // Pinned to the top of lists (set with scripts/feature-agency.js).
    isFeatured: { type: Boolean, default: false, index: true },
    isVerified: { type: Boolean, default: false },
    startingPrice: { type: Number, default: 0 },
    imageType: { type: String, default: 'mountain' },
    // All the landscapes it covers (agency picks several); imageType is the first.
    imageTypes: [{ type: String }],
    // The agency account that runs this page (signed up in the app). Pages
    // with an owner stay hidden from travellers until isVerified is set by us.
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    // Business contact details, only shown to the owner and to us (never public).
    phone: { type: String, default: '', select: false },
    gstin: { type: String, default: '', select: false },
    phoneVerified: { type: Boolean, default: false },
    submittedAt: { type: Date },
  },
  { timestamps: true }
);

// One agency page per owner account (legacy pages have no owner).
agencySchema.index(
  { owner: 1 },
  { unique: true, partialFilterExpression: { owner: { $type: 'objectId' } }, name: 'owner_unique' }
);
agencySchema.index({ region: 1, rating: -1 });

module.exports = mongoose.model('Agency', agencySchema);
