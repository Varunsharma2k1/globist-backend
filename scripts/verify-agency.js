/**
 * Review business partners (travel agencies and/or hostels & stays) that
 * signed up in the app, and approve (or revoke) them. Until approved, the
 * business is hidden from travellers and can only save drafts.
 *
 *   node scripts/verify-agency.js                 # list agencies waiting for review
 *   node scripts/verify-agency.js <agencyId>      # approve (payout KYC must be verified)
 *   node scripts/verify-agency.js <agencyId> --force   # approve a payout marked "review"
 *   node scripts/verify-agency.js <agencyId> --revoke
 *
 * Shows the private phone/GSTIN and payout check so you can review them.
 * "review" = the KYC provider wasn't set up, or the bank name only partly
 * matched the PAN name: look at both names (call the partner) before --force.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const { connectDB } = require('../src/infra/mongo');
const Agency = require('../src/modules/trips/agency.model');
require('../src/modules/users/user.model'); // registers User for .populate('owner')
const Trip = require('../src/modules/trips/trip.model');
const { Stay } = require('../src/modules/stays/stay.models');

function payoutLine(p) {
  if (!p?.status) return 'NOT ADDED (cannot approve yet)';
  const names = p.panName || p.nameAtBank ? `  PAN name: ${p.panName || '?'}  bank name: ${p.nameAtBank || '?'}` : '';
  return `${p.status.toUpperCase()} via ${p.provider}  PAN ${p.panMasked} (${p.panType})  a/c ••${p.accountLast4} ${p.ifsc}${names}${p.nameMatch ? `  [${p.nameMatch}]` : ''}`;
}

(async () => {
  const [id] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const revoke = process.argv.includes('--revoke');
  const force = process.argv.includes('--force');
  await connectDB();
  if (!id) {
    // Not approved yet, or approved but their new bank account needs a look.
    const waiting = await Agency.find({
      owner: { $type: 'objectId' },
      $or: [{ isVerified: { $ne: true } }, { 'payout.status': 'review' }],
    })
      .select('+phone +gstin name location owner submittedAt phoneVerified kinds isVerified payout.status')
      .select(Agency.PAYOUT_FIELDS)
      .populate('owner', 'name email')
      .sort({ submittedAt: 1 })
      .lean();
    if (!waiting.length) console.log('No businesses waiting for review.');
    for (const a of waiting) {
      const runs = (a.kinds?.length ? a.kinds : ['trips']).join(' + ');
      console.log(`${a._id}  ${a.name} — ${a.location}  [${runs}]${a.isVerified ? '  (approved; bank changed)' : ''}`);
      console.log(
        `    owner: ${a.owner?.name} <${a.owner?.email}>  phone: ${a.phone || '-'}${a.phoneVerified ? ' (OTP ✓)' : ''}  GSTIN: ${a.gstin || '-'}`
      );
      console.log(`    payout: ${payoutLine(a.payout)}`);
    }
    console.log('\nApprove: node scripts/verify-agency.js <agencyId>');
  } else if (!mongoose.isValidObjectId(id)) {
    console.log('That is not an agency id. Run with no arguments to list them.');
  } else {
    const found = await Agency.findById(id)
      .select(['name', 'payout.status', ...Agency.PAYOUT_FIELDS])
      .lean();
    const status = found?.payout?.status;
    if (found && !revoke && status !== 'verified' && !(status === 'review' && force)) {
      console.log(`✗ Not approved: payout is ${status ? '"review" (check it, then add --force)' : 'not added yet'}.`);
      console.log(`  payout: ${payoutLine(found.payout)}`);
      return mongoose.disconnect();
    }
    const set = { isVerified: !revoke, revokedAt: revoke ? new Date() : null }; // same marks as the admin area
    if (!revoke && status === 'review')
      Object.assign(set, { 'payout.status': 'verified', 'payout.verifiedAt': new Date() });
    const agency = await Agency.findByIdAndUpdate(id, { $set: set }, { new: true });
    if (!agency) console.log('No agency with that id.');
    else {
      if (revoke) {
        await Trip.updateMany({ agency: agency._id, status: 'live' }, { $set: { status: 'paused' } });
        await Stay.updateMany({ agency: agency._id, status: 'live' }, { $set: { status: 'paused' } });
      }
      console.log(
        `${revoke ? '✗ Revoked' : '✓ Verified'} "${agency.name}".${revoke ? ' Its live trips and stays are paused.' : ''}`
      );
    }
  }
  await mongoose.disconnect();
})();
