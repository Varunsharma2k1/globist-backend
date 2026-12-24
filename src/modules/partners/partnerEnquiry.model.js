const mongoose = require('mongoose');

/** A business that left its contact details on the website. One per email address. */
const partnerEnquirySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    email: { type: String, required: true, maxlength: 254, unique: true },
    phone: { type: String, required: true, maxlength: 16 },
  },
  { timestamps: true, collection: 'website_enquiries' }
);

module.exports = mongoose.model('PartnerEnquiry', partnerEnquirySchema);
