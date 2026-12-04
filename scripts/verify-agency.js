/**
 * Review agencies that signed up in the app and approve (or revoke) them.
 * Until approved, an agency's page is hidden from travellers and it can only
 * save trips as drafts.
 *
 *   node scripts/verify-agency.js                 # list agencies waiting for review
 *   node scripts/verify-agency.js <agencyId>      # approve
 *   node scripts/verify-agency.js <agencyId> --revoke
 *
 * Shows the private phone/GSTIN so you can check them before approving.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
const Trip = require('../src/modules/trips/trip.model');

(async () => {
  const [id] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const revoke = process.argv.includes('--revoke');
  await connectDB();
  if (!id) {
    const waiting = await Agency.find({ owner: { $type: 'objectId' }, isVerified: { $ne: true } })
      .select('+phone +gstin name location owner submittedAt phoneVerified')
      .populate('owner', 'name email')
      .sort({ submittedAt: 1 })
      .lean();
    if (!waiting.length) console.log('No agencies waiting for review.');
    for (const a of waiting) {
      console.log(`${a._id}  ${a.name} — ${a.location}`);
      console.log(
        `    owner: ${a.owner?.name} <${a.owner?.email}>  phone: ${a.phone || '-'}${a.phoneVerified ? ' (OTP ✓)' : ''}  GSTIN: ${a.gstin || '-'}`
      );
    }
    console.log('\nApprove: node scripts/verify-agency.js <agencyId>');
  } else if (!mongoose.isValidObjectId(id)) {
    console.log('That is not an agency id. Run with no arguments to list them.');
  } else {
    const agency = await Agency.findByIdAndUpdate(id, { $set: { isVerified: !revoke } }, { new: true });
    if (!agency) console.log('No agency with that id.');
    else {
      if (revoke) await Trip.updateMany({ agency: agency._id, status: 'live' }, { $set: { status: 'paused' } });
      console.log(
        `${revoke ? '✗ Revoked' : '✓ Verified'} "${agency.name}".${revoke ? ' Its live trips are paused.' : ''}`
      );
    }
  }
  await mongoose.disconnect();
})();
