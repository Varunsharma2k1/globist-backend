/**
 * Payout details for a business partner: the PAN and the bank account that
 * booking money goes to. Both are checked with the KYC provider and the
 * bank account must be in the PAN holder's name. Required before we approve
 * a business or it can publish anything.
 *
 * Privacy: the full PAN and account number are never stored (masked copies
 * plus keyed hashes), and on a failed check we never say whose name a PAN or
 * account belongs to, so this can't be used to look people up.
 */
const crypto = require('crypto');
const env = require('../../config/env');
const { HttpError } = require('../../shared/http');
const Agency = require('../trips/agency.model');
const kyc = require('../../integrations/kyc');
const { cache } = require('../../infra/redis');

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_RE = /^[0-9]{9,18}$/;
const PAN_TYPES = { P: 'Individual', C: 'Company', F: 'Firm / LLP', H: 'HUF', A: 'AOP', T: 'Trust', B: 'BOI' };
// Bank account name vs PAN name. Moderate matches (e.g. a shop name vs the
// owner's name) go to a person instead of failing outright.
const AUTO_OK = ['DIRECT_MATCH', 'GOOD_PARTIAL_MATCH'];
const NEEDS_REVIEW = ['MODERATE_PARTIAL_MATCH'];
// Each check costs money (and guessing must stay slow): this many a day per business.
const CHECKS_PER_DAY = 5;

const bad = (message, code) => new HttpError(400, message, code);
const hash = (kind, value) =>
  crypto
    .createHmac('sha256', env.kyc.hashSecret || env.auth.jwtSecret)
    .update(`${kind}:${value}`)
    .digest('hex');

function parse(body = {}) {
  const pan = String(body.pan || '')
    .replace(/\s/g, '')
    .toUpperCase();
  const account = String(body.accountNumber || '').replace(/[\s-]/g, '');
  const ifsc = String(body.ifsc || '')
    .replace(/\s/g, '')
    .toUpperCase();
  if (!PAN_RE.test(pan)) throw bad('Enter a valid 10-character PAN, like ABCDE1234F', 'INVALID_PAN');
  if (!ACCOUNT_RE.test(account)) throw bad('Enter a valid bank account number (9 to 18 digits)', 'INVALID_ACCOUNT');
  if (!IFSC_RE.test(ifsc)) throw bad('Enter a valid 11-character IFSC code, like HDFC0001234', 'INVALID_IFSC');
  return { pan, account, ifsc };
}

/** What the partner (and the dashboard) sees: masked, no hashes. */
function summary(agency) {
  const p = agency?.payout;
  if (!p?.status) return null;
  return {
    status: p.status,
    panMasked: p.panMasked,
    panType: PAN_TYPES[p.panType] || 'Other',
    panName: p.panName || '',
    accountLast4: p.accountLast4,
    ifsc: p.ifsc,
    bankName: p.bankName || '',
    nameAtBank: p.nameAtBank || '',
    verifiedAt: p.verifiedAt || null,
  };
}

async function check({ pan, account, ifsc }) {
  const panRes = await kyc.verifyPan(pan);
  if (panRes.mock) return { status: 'review', provider: 'manual' };
  if (!panRes.ok) throw bad('We couldn’t verify this PAN. Check it and try again', 'PAN_NOT_VERIFIED');
  const bankRes = await kyc.verifyBank({ account, ifsc, name: panRes.name });
  if (bankRes.mock) return { status: 'review', provider: 'manual', panName: panRes.name, refs: [panRes.ref] };
  if (!bankRes.ok) throw bad(bankRes.reason, 'BANK_NOT_VERIFIED');
  const result = {
    provider: 'cashfree',
    panName: panRes.name,
    nameAtBank: bankRes.nameAtBank,
    bankName: bankRes.bankName,
    nameMatch: bankRes.nameMatch,
    refs: [panRes.ref, bankRes.ref].filter(Boolean),
  };
  if (AUTO_OK.includes(bankRes.nameMatch)) return { ...result, status: 'verified', verifiedAt: new Date() };
  if (NEEDS_REVIEW.includes(bankRes.nameMatch)) return { ...result, status: 'review' };
  throw bad(
    'This bank account isn’t in the name of the PAN holder. Use an account held in the same name as the PAN',
    'NAME_MISMATCH'
  );
}

async function save(user, body) {
  const fields = parse(body);
  const agency = await Agency.findOne({ owner: user._id }).select(
    ['payout.panHash', 'payout.accountHash', ...Agency.PAYOUT_FIELDS].map((field) => `+${field}`).join(' ')
  );
  if (!agency) throw new HttpError(404, 'Set up your business profile first', 'AGENCY_PROFILE_MISSING');
  const panHash = hash('pan', fields.pan);
  const accountHash = hash('acct', `${fields.ifsc}:${fields.account}`);
  const current = agency.payout;

  // The PAN is who gets paid: once set it can't be swapped in the app.
  if (current?.panHash && current.panHash !== panHash) {
    throw new HttpError(409, 'Your PAN can’t be changed in the app. Write to support to change it', 'PAN_LOCKED');
  }
  if (current?.status && current.panHash === panHash && current.accountHash === accountHash) {
    return summary(agency); // nothing changed: don't pay for another check
  }
  if (await Agency.exists({ 'payout.panHash': panHash, _id: { $ne: agency._id } })) {
    throw new HttpError(409, 'This PAN is already linked to another business on TripTape', 'PAN_IN_USE');
  }

  const day = Math.floor(Date.now() / 86400000);
  if ((await cache.incr(`kyc:checks:${agency._id}:${day}`, 1, 86401)) > CHECKS_PER_DAY) {
    throw new HttpError(429, 'Too many tries today. Check your details and try again tomorrow', 'KYC_LIMIT');
  }
  const result = await check(fields);
  agency.payout = {
    panMasked: `••••••${fields.pan.slice(6)}`,
    panType: fields.pan[3],
    panHash,
    accountLast4: fields.account.slice(-4),
    accountHash,
    ifsc: fields.ifsc,
    ...result,
  };
  try {
    await agency.save();
  } catch (err) {
    if (err.code === 11000) {
      throw new HttpError(409, 'This PAN is already linked to another business on TripTape', 'PAN_IN_USE');
    }
    throw err;
  }
  await Agency.reviewAgain(agency._id);
  return summary(agency);
}

/** Publishing needs an approved business with payout details on file. */
function assertPublishable(agency, what = 'listings') {
  if (!agency.isVerified) {
    throw new HttpError(
      403,
      `You can publish ${what} once your business is verified. Save it as a draft for now.`,
      'AGENCY_NOT_VERIFIED'
    );
  }
  if (agency.owner && !agency.payout?.status) {
    throw new HttpError(403, 'Add your payout bank account before publishing', 'PAYOUT_REQUIRED');
  }
}

module.exports = { save, summary, assertPublishable, parse };
