/**
 * KYC checks for business partner payouts, via Cashfree Secure ID
 * (https://www.cashfree.com/docs, Verification API):
 *
 *   verifyPan(pan)                       → { ok, name, status, ref }
 *   verifyBank({ account, ifsc, name })  → { ok, nameAtBank, bankName, nameMatch, ref, reason }
 *
 * Unset keys → { mock: true }: nothing is checked and the caller sends the
 * details to a manual review (never treated as verified).
 * A provider outage throws a 503 so the partner can simply try again later.
 */
const env = require('../config/env');
const logger = require('../infra/logger');
const { HttpError } = require('../shared/http');

const BASE = {
  sandbox: 'https://sandbox.cashfree.com/verification',
  production: 'https://api.cashfree.com/verification',
};

// Bank-side failures the partner can fix by checking what they typed.
const BANK_REASONS = {
  INVALID_ACCOUNT_FAIL: 'That account number doesn’t exist at this bank',
  INVALID_IFSC_FAIL: 'That IFSC code is not valid',
  ACCOUNT_BLOCKED: 'This bank account is blocked. Use another account',
  NRE_ACCOUNT_FAIL: 'NRE accounts can’t receive payouts. Use a savings or current account',
};

async function post(path, body) {
  const base = BASE[env.kyc.cashfreeEnv] || BASE.sandbox;
  let res;
  try {
    res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': env.kyc.cashfreeClientId,
        'x-client-secret': env.kyc.cashfreeClientSecret,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    logger.warn('[kyc] request failed', { path, error: err.message });
    throw new HttpError(503, 'We couldn’t check your details right now. Try again in a few minutes', 'KYC_DOWN');
  }
  const data = await res.json().catch(() => ({}));
  // 400/422 = the details themselves were refused; anything else is on our/their side.
  if (res.status === 400 || res.status === 422) return { refused: true, data };
  if (!res.ok) {
    logger.warn('[kyc] provider error', { path, status: res.status, type: data?.type, code: data?.code });
    throw new HttpError(503, 'We couldn’t check your details right now. Try again in a few minutes', 'KYC_DOWN');
  }
  return { data };
}

async function verifyPan(pan) {
  if (!env.features.kyc) {
    logger.info('[kyc:dev] PAN not checked (no Cashfree keys)');
    return { mock: true };
  }
  const { refused, data } = await post('/pan', { pan });
  const ok = !refused && data.valid === true && (!data.pan_status || data.pan_status === 'VALID');
  return {
    ok,
    name: String(data.registered_name || data.name_pan_card || '').trim(),
    status: data.pan_status || (refused ? 'INVALID' : ''),
    ref: data.reference_id != null ? String(data.reference_id) : '',
  };
}

async function verifyBank({ account, ifsc, name }) {
  if (!env.features.kyc) {
    logger.info('[kyc:dev] bank account not checked (no Cashfree keys)');
    return { mock: true };
  }
  const { refused, data } = await post('/bank-account/sync', { bank_account: account, ifsc, name });
  const ok = !refused && data.account_status === 'VALID';
  return {
    ok,
    nameAtBank: String(data.name_at_bank || '').trim(),
    bankName: String(data.bank_name || data.ifsc_details?.bank || '').trim(),
    nameMatch: data.name_match_result || '',
    ref: data.reference_id != null ? String(data.reference_id) : '',
    reason: ok ? '' : BANK_REASONS[data.account_status_code] || 'We couldn’t verify this bank account',
  };
}

module.exports = { verifyPan, verifyBank };
