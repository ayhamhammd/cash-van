import { normalizeAgingRow } from './aging-normalize';

const zero = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
const sum = (b: typeof zero) => +(b.current + b.d1_30 + b.d31_60 + b.d61_90 + b.d90_plus).toFixed(3);

describe('normalizeAgingRow — the aging adds up (BE-1)', () => {
  it('an old invoice, a newer one and a partial payment: the payment clears the oldest first', () => {
    // 100.000 at 75 days, 50.000 at 10 days, 60.000 paid on account (not on an invoice):
    // the ERP reports totalOpen 90 but buckets of 150.
    const r = normalizeAgingRow({
      totalOpen: 90,
      buckets: { ...zero, d61_90: 100, d1_30: 50 },
    });
    expect(r.buckets).toEqual({ ...zero, d61_90: 40, d1_30: 50 });
    expect(sum(r.buckets)).toBe(r.totalOpen);
    expect(r.totalOpen).toBe(90);
    expect(r.overdue).toBe(90);
    expect(r.creditBalance).toBe(0);
  });

  it('a negative bucket (credit note on one invoice) pays the oldest debt, not its own age', () => {
    // The shape behind "61–90 = 318% of the total".
    const r = normalizeAgingRow({
      totalOpen: 1375.498,
      buckets: { ...zero, current: -3200.125, d1_30: 208, d61_90: 4367.623 },
    });
    expect(r.buckets.current).toBe(0);
    expect(r.buckets.d61_90).toBe(1167.498);
    expect(r.buckets.d1_30).toBe(208);
    expect(sum(r.buckets)).toBe(1375.498);
    for (const v of Object.values(r.buckets)) expect(v).toBeGreaterThanOrEqual(0);
    for (const v of Object.values(r.buckets)) expect(v).toBeLessThanOrEqual(r.totalOpen);
  });

  it('a brought-forward balance outside every invoice is aged as the oldest', () => {
    const r = normalizeAgingRow({ totalOpen: 149.552, buckets: { ...zero, current: -40 } });
    // opening balance 189.552, a 40.000 credit against it
    expect(r.buckets).toEqual({ ...zero, d90_plus: 149.552 });
    expect(r.totalOpen).toBe(149.552);
    expect(r.overdue).toBe(149.552);
  });

  it('a customer in net credit owes nothing and reports the credit apart', () => {
    const r = normalizeAgingRow({ totalOpen: -25.5, buckets: { ...zero, current: 10, d31_60: -35.5 } });
    expect(r.buckets).toEqual(zero);
    expect(r.totalOpen).toBe(0);
    expect(r.overdue).toBe(0);
    expect(r.creditBalance).toBe(25.5);
  });

  it('a clean row is left as it was', () => {
    const r = normalizeAgingRow({ totalOpen: 30.75, buckets: { ...zero, current: 10.25, d31_60: 20.5 } });
    expect(r.buckets).toEqual({ ...zero, current: 10.25, d31_60: 20.5 });
    expect(r.totalOpen).toBe(30.75);
    expect(r.overdue).toBe(20.5);
    expect(r.creditBalance).toBe(0);
  });
});
