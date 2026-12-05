const mongoose = require('mongoose');

const regionSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    spotCount: { type: Number, default: 0 },
    verifiedAgencies: { type: Number, default: 0 },
    imageType: { type: String, default: 'mountain' },
    subLocations: [{ type: String }],
    description: { type: String, default: '' },
    isFeatured: { type: Boolean, default: false },
    imageUrl: { type: String, default: '' },
    tagline: { type: String, default: '' },
    // Region Hub: stable URL key ("himachal-pradesh") and the places state
    // code ("HP"). Optional: derived from the name when missing (regionHub/regionKeys).
    key: { type: String, trim: true, lowercase: true, index: { unique: true, sparse: true } },
    stateCode: { type: String, trim: true, uppercase: true },
    heroTape: { type: mongoose.Schema.Types.ObjectId, ref: 'Reel' }, // curated hero video
  },
  { timestamps: true }
);

module.exports = mongoose.model('Region', regionSchema);
