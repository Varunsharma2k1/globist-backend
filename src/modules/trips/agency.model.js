const crypto = require('crypto');
const mongoose = require('mongoose');

// Partner IDs: no look-alike characters (0/O, 1/I/L), so they're easy to read out.
const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newPartnerCode = () =>
  `TT-${Array.from(crypto.randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('')}`;
/** "Zostel  Manali!" -> "zostelmanali": how names are compared for uniqueness. */
const nameKeyOf = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]/g, '');

const agencySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    // Normalised name: business names are unique (see nameKeyOf).
    nameKey: { type: String, index: true },
    // Partner ID, e.g. TT-7F3K2Q: given when the business is created, never
    // changes, unique. Stamped on every booking, stay booking and affiliated
    // tape (agencyCode) so each record says which partner it belongs to.
    code: { type: String },
    description: { type: String, default: '' },
    location: { type: String, default: '' },
    region: { type: mongoose.Schema.Types.ObjectId, ref: 'Region' },
    categories: [{ type: String }],
    // What this business partner runs. Missing (older pages) = trips only.
    kinds: { type: [{ type: String, enum: ['trips', 'stays'] }], default: undefined },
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
    revokedAt: { type: Date, select: false }, // when we took its approval back (admin area)
    // Looked at and not approved (admin area). Cleared when the partner changes their details.
    rejectedAt: { type: Date, select: false },
    rejectReason: { type: String, select: false, maxlength: 300 }, // our own note
    // Where booking money is paid out, checked by KYC (PAN + bank, names must
    // match). Never the full PAN or account number: masked for display, keyed
    // hashes (select: false) to spot one PAN behind several businesses.
    payout: {
      status: { type: String, enum: ['verified', 'review'] }, // review = we check it by hand
      // Private from here on: read them with Agency.PAYOUT_FIELDS, never on public pages.
      panMasked: { type: String, select: false },
      panType: { type: String, select: false }, // 4th PAN letter: P person, C company, F firm…
      panHash: { type: String, select: false },
      panName: { type: String, select: false }, // name on the PAN, from the tax department
      accountLast4: { type: String, select: false },
      accountHash: { type: String, select: false },
      ifsc: { type: String, select: false },
      bankName: { type: String, select: false },
      nameAtBank: { type: String, select: false },
      nameMatch: { type: String, select: false }, // provider's result, e.g. DIRECT_MATCH
      provider: { type: String, select: false }, // cashfree | manual
      refs: { type: [String], select: false },
      verifiedAt: Date,
    },
  },
  { timestamps: true }
);

agencySchema.pre('validate', function setKeys() {
  if (this.isModified('name') || !this.nameKey) this.nameKey = nameKeyOf(this.name);
  if (!this.code) this.code = newPartnerCode();
});

// One agency page per owner account (legacy pages have no owner).
agencySchema.index(
  { owner: 1 },
  { unique: true, partialFilterExpression: { owner: { $type: 'objectId' } }, name: 'owner_unique' }
);
agencySchema.index({ region: 1, rating: -1 });
agencySchema.index(
  { code: 1 },
  { unique: true, partialFilterExpression: { code: { $type: 'string' } }, name: 'code_unique' }
);
// One PAN pays out to one business only (stops a banned partner reopening).
agencySchema.index(
  { 'payout.panHash': 1 },
  { unique: true, partialFilterExpression: { 'payout.panHash': { $type: 'string' } }, name: 'payout_pan_unique' }
);

const Agency = mongoose.model('Agency', agencySchema);
Agency.nameKeyOf = nameKeyOf;
// The bank details a partner sees about themselves, and we see when reviewing them.
Agency.PAYOUT_FIELDS = ['panMasked', 'panType', 'panName', 'accountLast4', 'ifsc', 'bankName', 'nameAtBank']
  .concat('nameMatch', 'provider')
  .map((field) => `payout.${field}`);

/**
 * The partner ID of a business (doc or id), giving one now to an older
 * business that doesn't have it yet. Atomic: two requests can't give two IDs.
 */
Agency.codeFor = async function codeFor(agency) {
  if (!agency) return undefined;
  if (agency.code) return agency.code;
  const id = agency._id || agency;
  for (let attempt = 0; attempt < 4; attempt++) {
    const found = await Agency.findById(id).select('code').lean();
    if (!found) return undefined;
    if (found.code) return found.code;
    try {
      await Agency.updateOne({ _id: id, code: { $in: [null, ''] } }, { $set: { code: newPartnerCode() } });
    } catch (err) {
      if (err.code !== 11000) throw err; // that ID was taken: try another
    }
  }
  return (await Agency.findById(id).select('code').lean())?.code;
};

/** The partner changed their details: a business we didn't approve goes back to waiting for review. */
Agency.reviewAgain = (id) => Agency.updateOne({ _id: id }, { $unset: { rejectedAt: 1, rejectReason: 1 } });

module.exports = Agency;
