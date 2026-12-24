/**
 * Businesses that left their contact details on the website, newest first.
 *
 *   node scripts/partner-enquiries.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const PartnerEnquiry = require('../src/modules/partners/partnerEnquiry.model');

(async () => {
  await connectDB();
  const enquiries = await PartnerEnquiry.find().sort({ createdAt: -1 }).lean();
  if (!enquiries.length) console.log('No partner enquiries yet.');
  for (const e of enquiries)
    console.log(`${e.createdAt.toISOString().slice(0, 10)}  ${e.name} <${e.email}>  ${e.phone}`);
  await mongoose.disconnect();
})();
