import type { AgingBuckets } from './ar.service';

/**
 * Make one customer's aging add up: Σ buckets = totalOpen, no bucket negative.
 *
 * The ERP's `ar/aging` row does not add up on its own, for two reasons:
 *
 * 1. A NEGATIVE per-invoice open (a credit note or an overpayment on one invoice)
 *    stays in that invoice's age bucket, so one bucket goes negative and another
 *    is left looking larger than the whole debt (61–90 at 318% of the total).
 * 2. `totalOpen` also holds what no invoice carries: on-account receipts (which
 *    lower it) and an imported opening balance (which raises it). Neither is in
 *    any bucket, so Σ buckets and totalOpen disagree.
 *
 * Here every credit — a negative bucket, or an on-account receipt — pays off the
 * OLDEST debt first (FIFO), the way a collector reads it. A brought-forward
 * balance has no date and predates every invoice, so it is aged as the oldest
 * (90+). A customer whose credits exceed the debt owes nothing: all buckets are
 * zero and the rest is reported as `creditBalance`, kept apart from the aging.
 *
 * Works in fils (thousandths) so the result adds up exactly.
 */
export interface NormalizedAging {
  totalOpen: number;
  overdue: number;
  buckets: AgingBuckets;
  /** What the shop holds in credit (> 0) when it owes nothing; else 0. */
  creditBalance: number;
}

/** Oldest first: the order a credit pays debt off in. */
const OLDEST_FIRST: (keyof AgingBuckets)[] = ['d90_plus', 'd61_90', 'd31_60', 'd1_30', 'current'];

const toFils = (jod: number | null | undefined) => Math.round((Number(jod) || 0) * 1000);
const toJod = (fils: number) => fils / 1000;

export function normalizeAgingRow(row: { totalOpen: number; buckets: AgingBuckets }): NormalizedAging {
  const b: Record<keyof AgingBuckets, number> = {
    current: toFils(row.buckets?.current),
    d1_30: toFils(row.buckets?.d1_30),
    d31_60: toFils(row.buckets?.d31_60),
    d61_90: toFils(row.buckets?.d61_90),
    d90_plus: toFils(row.buckets?.d90_plus),
  };
  const total = toFils(row.totalOpen);
  const inBuckets = OLDEST_FIRST.reduce((s, k) => s + b[k], 0);

  let credit = 0;
  // What totalOpen holds outside the buckets.
  const outside = total - inBuckets;
  if (outside > 0) b.d90_plus += outside; // brought-forward debt: the oldest there is
  else credit += -outside; // on-account receipts

  for (const k of OLDEST_FIRST) {
    if (b[k] < 0) {
      credit += -b[k];
      b[k] = 0;
    }
  }
  for (const k of OLDEST_FIRST) {
    if (credit <= 0) break;
    const take = Math.min(credit, b[k]);
    b[k] -= take;
    credit -= take;
  }

  const owed = OLDEST_FIRST.reduce((s, k) => s + b[k], 0);
  return {
    totalOpen: toJod(owed),
    overdue: toJod(owed - b.current),
    buckets: {
      current: toJod(b.current),
      d1_30: toJod(b.d1_30),
      d31_60: toJod(b.d31_60),
      d61_90: toJod(b.d61_90),
      d90_plus: toJod(b.d90_plus),
    },
    creditBalance: toJod(credit),
  };
}
