/* Kept free of imports so paymentCorrection.test.mjs can load it alone. */

/**
 * A bill's paid amount after one of its payments changes from `oldPaise` to `newPaise`.
 *
 * Paid is capped at the bill amount when a payment is recorded, so an over-payment
 * only partly shows in `paidAmountPaise`. `sourcesPaise` (every app payment and
 * wallet settlement on the bill) recovers that hidden excess, so lowering an
 * over-payment to the real figure doesn't wrongly reopen the bill. Paid amounts with
 * no row behind them (legacy data) make the excess negative, which is ignored.
 */
export function correctedPaidPaise(
  bill: { billAmountPaise: bigint; paidAmountPaise: bigint },
  sourcesPaise: bigint,
  oldPaise: bigint,
  newPaise: bigint,
) {
  const zero = BigInt(0);
  const excess = sourcesPaise > bill.paidAmountPaise ? sourcesPaise - bill.paidAmountPaise : zero;
  const next = bill.paidAmountPaise + excess + newPaise - oldPaise;
  if (next < zero) return zero;
  return next > bill.billAmountPaise ? bill.billAmountPaise : next;
}
