// Sales-tax split for Amazon purchases. LDAS is GST/HST registered and claims ITCs:
//   GST/HST  -> recoverable (kept out of P&L)
//   PST/QST  -> not recoverable (added to product cost)
export interface Rate { recoverable_pct: number; nonrecoverable_pct: number }
export type TaxCheck = "ok" | "mismatch" | "unknown_province";

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface TaxSplit {
  tax_total: number;
  tax_expected: number | null;
  tax_recoverable: number;
  tax_nonrecoverable: number;
  tax_check: TaxCheck;
}

/** items: unit price + qty (Amazon rounds tax per unit). total: amount charged incl. tax. */
export function splitTax(
  items: { unit_price: number; quantity: number }[],
  shipping: number,
  total: number,
  rate: Rate | null,
): TaxSplit {
  const subtotal = r2(items.reduce((s, i) => s + i.unit_price * i.quantity, 0));
  const tax_total = r2(total - subtotal - shipping);
  if (!rate) {
    // Unknown province: treat all as recoverable but flag it.
    return { tax_total, tax_expected: null, tax_recoverable: tax_total, tax_nonrecoverable: 0, tax_check: "unknown_province" };
  }
  const pct = Number(rate.recoverable_pct) + Number(rate.nonrecoverable_pct);
  const units = items.reduce((s, i) => s + i.quantity, 0) || 1;
  const tax_expected = r2(items.reduce((s, i) => s + r2(i.unit_price * pct) * i.quantity, 0) + r2(shipping * pct));
  const tolerance = 0.01 * units + 0.01;
  const tax_check: TaxCheck = Math.abs(tax_total - tax_expected) <= tolerance ? "ok" : "mismatch";
  const tax_nonrecoverable = pct === 0 ? 0 : r2(tax_total * (Number(rate.nonrecoverable_pct) / pct));
  return { tax_total, tax_expected, tax_recoverable: r2(tax_total - tax_nonrecoverable), tax_nonrecoverable, tax_check };
}

/** Refund emails show the amount incl. tax. Split back into pre-tax and non-recoverable tax. */
export function splitRefund(totalRefund: number, rate: Rate | null) {
  const pct = rate ? Number(rate.recoverable_pct) + Number(rate.nonrecoverable_pct) : 0.13;
  const pretax = r2(totalRefund / (1 + pct));
  const nonrec = rate ? r2(pretax * Number(rate.nonrecoverable_pct)) : 0;
  return { refund_pretax: pretax, refund_nonrecoverable_tax: nonrec };
}
