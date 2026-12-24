/**
 * The booking side of a payment. The payments module handles the gateway; each
 * kind of booking says what captured money and refunds mean for it:
 *
 *   applyPayment(payment)  -> paise used by the booking (0 if it can't take it).
 *                             Must be idempotent: called again for the same
 *                             payment, it returns the amount it used the first time.
 *   onRefundUpdate(refund) -> keep the booking's refund summary in step.
 *
 * Required lazily, so the booking modules can use the payments module too.
 */
const ADAPTERS = {
  trip: () => require('../booking/tripPayments'),
  stay: () => require('../stays/stays.payments'),
};

function of(kind) {
  const load = ADAPTERS[kind];
  if (!load) throw new Error(`No payment adapter for "${kind}"`);
  return load();
}

module.exports = { of };
