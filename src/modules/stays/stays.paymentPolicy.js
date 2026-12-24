/**
 * How a stay is paid. The host picks one per property; each booking keeps a
 * copy of the plan it was made under (paymentPlan), so a later change never
 * alters a booking.
 *
 *   pay_at_property  nothing charged online: the guest pays the host on
 *                    arrival. Cancelling refunds nothing (nothing was paid).
 *   full_online      the whole stay is paid when booking.
 *   deposit          depositPercent (10–90%) is paid online when booking,
 *                    the rest at the property.
 *
 * Booking.com also offers card pre-authorisations (a hold, charged later).
 * Not offered here: a Razorpay authorisation lapses after a few days, far too
 * soon for stays booked weeks ahead. A deposit protects the host the same way.
 *
 * A property without a mode follows STAYS_PAY_ONLINE: off = pay_at_property,
 * on = full_online. Pure functions; amounts in paise.
 */
const env = require('../../config/env');

const MODES = ['pay_at_property', 'full_online', 'deposit'];
const DEPOSIT = { min: 10, max: 90, default: 20 };

function modeOf(stay) {
  const mode = stay?.paymentPolicy?.mode;
  if (MODES.includes(mode)) return mode;
  return env.payments.staysOnline ? 'full_online' : 'pay_at_property';
}

const depositPercentOf = (stay) =>
  Math.min(Math.max(Number(stay?.paymentPolicy?.depositPercent) || DEPOSIT.default, DEPOSIT.min), DEPOSIT.max);

/** The plan saved on a new stay booking for a total in rupees. */
function planFor(stay, totalAmountRupees) {
  const total = Math.round(Number(totalAmountRupees) * 100);
  const mode = modeOf(stay);
  let dueNow = 0;
  if (mode === 'full_online') dueNow = total;
  if (mode === 'deposit') dueNow = Math.min(total, Math.ceil((total * depositPercentOf(stay)) / 10000) * 100);
  return {
    mode,
    depositPercent: mode === 'deposit' ? depositPercentOf(stay) : undefined,
    totalPaise: total,
    dueNowPaise: dueNow,
    payAtPropertyPaise: total - dueNow,
    amountPaidPaise: 0,
    amountRefundedPaise: 0,
    applied: [],
  };
}

module.exports = { MODES, DEPOSIT, modeOf, planFor };
