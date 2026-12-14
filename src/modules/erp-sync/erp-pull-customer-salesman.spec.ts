import { ErpSyncService } from './erp-sync.service';

/**
 * The customer pull now brings a salesman assigned in the ERP into VanFlow.
 *
 * The rules live in customer-salesman-sync.ts and have their own spec; this pins
 * what the pull DOES with each decision: which rep the customer ends up on, that
 * an ERP choice is DIRECT (an area change must not undo it), what it remembers
 * for next time, and when it hands VanFlow's salesman to the outbox instead.
 */
type Cust = {
  customerNumber: string;
  repId?: string | null;
  repSource?: string | null;
  erpSalesmanCode?: string | null;
  erpSalesmanSeenAt?: Date | null;
};

function run(inFlight: string[] = []) {
  return {
    repIdByCode: new Map([['101', 'rep-101'], ['102', 'rep-102']]),
    codeByRepId: new Map([['rep-101', '101'], ['rep-102', '102']]),
    inFlight: new Set(inFlight),
    applied: 0,
    pushed: 0,
    unknown: new Map<string, number>(),
  };
}

const sync = (cust: Cust, erp: Record<string, unknown>, r = run()) =>
  (ErpSyncService.prototype as unknown as {
    syncSalesmanFromErp: (c: Cust, e: unknown, r: unknown) => boolean;
  }).syncSalesmanFromErp.call({}, cust, { id: 'e1', code: cust.customerNumber, ...erp }, r);

const seen = new Date('2026-12-01T00:00:00Z');

describe('customer pull — salesman from the ERP', () => {
  it('moves the customer onto the rep the ERP chose, as a DIRECT choice', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-101', repSource: 'AREA', erpSalesmanCode: '101', erpSalesmanSeenAt: seen };
    const r = run();
    expect(sync(cust, { salesmanCode: '102' }, r)).toBe(false);
    expect(cust.repId).toBe('rep-102');
    expect(cust.repSource).toBe('DIRECT');
    expect(cust.erpSalesmanCode).toBe('102');
    expect(r.applied).toBe(1);
  });

  it('clears the customer when the ERP cleared him', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-101', repSource: 'DIRECT', erpSalesmanCode: '101', erpSalesmanSeenAt: seen };
    sync(cust, { salesmanCode: null });
    expect(cust.repId).toBeNull();
    expect(cust.repSource).toBeNull();
    expect(cust.erpSalesmanCode).toBeNull();
  });

  it('fills a customer created in the ERP with his salesman on the first pull', () => {
    const cust: Cust = { customerNumber: 'C1' };
    sync(cust, { salesmanCode: '101' });
    expect(cust.repId).toBe('rep-101');
    expect(cust.erpSalesmanSeenAt).toBeInstanceOf(Date);
  });

  it('asks for VanFlow’s salesman to be sent, rather than clearing it', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-101' };
    const r = run();
    expect(sync(cust, { salesmanCode: null }, r)).toBe(true);
    expect(cust.repId).toBe('rep-101');
    expect(r.pushed).toBe(1);
  });

  it('leaves a customer alone while VanFlow’s own change is still being delivered', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-102', erpSalesmanCode: '101', erpSalesmanSeenAt: seen };
    expect(sync(cust, { salesmanCode: '101' }, run(['C1']))).toBe(false);
    expect(cust.repId).toBe('rep-102');
    expect(cust.erpSalesmanSeenAt).toBe(seen); // not re-recorded
  });

  it('counts an ERP salesman with no VanFlow rep, and changes nothing', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-101', erpSalesmanCode: '101', erpSalesmanSeenAt: seen };
    const r = run();
    sync(cust, { salesmanCode: '999' }, r);
    expect(cust.repId).toBe('rep-101');
    expect(cust.erpSalesmanCode).toBe('101');
    expect(r.unknown.get('999')).toBe(1);
  });

  it('changes nothing at all against an ERP that does not send the field', () => {
    const cust: Cust = { customerNumber: 'C1', repId: 'rep-101' };
    expect(sync(cust, {})).toBe(false);
    expect(cust).toEqual({ customerNumber: 'C1', repId: 'rep-101' });
  });
});
