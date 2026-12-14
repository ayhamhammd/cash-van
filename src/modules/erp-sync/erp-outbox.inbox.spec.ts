import { ErpOutboxService } from './erp-outbox.service';

/**
 * The "not in the ERP" screen's rows: what the office needs to act on a
 * document the ERP has not taken. The query itself was checked against a real
 * Postgres; this pins what is done with its rows.
 *
 * Constructor arg order: erp, settings, cashAccounts, outbox(3), idmap,
 * headers, lines, tobaccoProfiles, collections(8), customers,
 * salesmanSettlements, payments, itemUnits, stockRequests, reps, cheques(15).
 */
function svc(raw: unknown[], counts: unknown, cols: unknown[] = [], cheques: unknown[] = []) {
  const query = jest.fn().mockResolvedValueOnce(raw).mockResolvedValueOnce([counts]);
  const args: unknown[] = new Array(19).fill(null);
  args[3] = { manager: { query } };
  args[8] = { find: jest.fn().mockResolvedValue(cols) };
  args[15] = { find: jest.fn().mockResolvedValue(cheques) };
  return {
    query,
    s: new (ErpOutboxService as unknown as new (...a: unknown[]) => ErpOutboxService)(...args),
  };
}

const row = (over: Record<string, unknown>) => ({
  id: 'o1', kind: 'SALE_INVOICE', ref: 'INV-1', status: 'failed', attempts: 2, error: 'boom',
  result_ref: null, created_at: '2026-12-14T07:00:00Z', updated_at: '2026-12-14T08:00:00Z',
  user_code: '7', number: 'INV-1', customer_name: 'روابي', customer_number: '1113',
  document_date: '2026-12-14T06:00:00Z', amount: '260.900',
  ...over,
});

describe('ErpOutboxService.inbox', () => {
  it('returns rows with rep, customer, date and amount, plus whole-table counts', async () => {
    const { s } = svc([row({})], { total: '1', pending: '4', failed: '1' });
    const out = await s.inbox({ status: 'failed' });
    expect(out).toMatchObject({ total: 1, pending: 4, failed: 1 });
    expect(out.items[0]).toMatchObject({
      number: 'INV-1', userCode: '7', customerName: 'روابي', customerNumber: '1113',
      amount: 260.9, attempts: 2, error: 'boom',
      documentDate: '2026-12-14T06:00:00.000Z',
    });
  });

  it('counts a dead letter as failed — both mean "not in the ERP, needs someone"', async () => {
    const { s, query } = svc([], { total: '0', pending: '0', failed: '0' });
    await s.inbox({ status: 'failed' });
    expect(query.mock.calls[0][1][0]).toEqual(['failed', 'dead_letter']);
  });

  it('flags a cheque missing its due date, so the screen offers Complete cheque', async () => {
    const pay = row({ id: 'o2', kind: 'PAYMENT', ref: 'col-1', number: 'C-203-000024' });
    const { s } = svc(
      [pay],
      { total: '1', pending: '0', failed: '1' },
      [{ id: 'col-1', method: 'cheque' }],
      [{ id: 'ch-1', collectionId: 'col-1', chequeNumber: '4893', dueDate: null }],
    );
    const out = await s.inbox({ status: 'failed' });
    expect(out.items[0].number).toBe('C-203-000024');
    expect(out.items[0].chequeGaps?.[0].missing).toContain('dueDate');
  });

  it('gives null amount and date for kinds that carry neither', async () => {
    const { s } = svc(
      [row({ kind: 'CUSTOMER_SALESMAN', ref: '463', number: null, amount: null, document_date: null, user_code: null })],
      { total: '1', pending: '1', failed: '0' },
    );
    const out = await s.inbox({});
    expect(out.items[0]).toMatchObject({ amount: null, documentDate: null, number: null, ref: '463' });
  });

  it('caps the page at 200 whatever is asked', async () => {
    const { s, query } = svc([], { total: '0', pending: '0', failed: '0' });
    await s.inbox({ limit: 5000 });
    expect(query.mock.calls[0][1][1]).toBe(200);
  });
});
