import { DataSource } from 'typeorm';

import { StockRequestsService } from './stock-requests.service';

const HAS_DB = Boolean(process.env.DB_NAME);
const run = HAS_DB ? describe : describe.skip;

const P = 'ZZLOAD';
const REQUESTER = '00000000-0000-4000-8000-00000000a001';

/**
 * The office's transfer is the ONLY thing that moves a request's goods; the
 * salesman's "received the goods" is a confirmation that he checked them.
 */
run('a stock request moves the goods once, by the office transfer (real DB)', () => {
  let ds: DataSource;
  let vouchersMade: string[];
  let failNextVoucher: boolean;

  const q = (sql: string, params: unknown[] = []) => ds.query(sql, params);

  async function purge() {
    await q(`DELETE FROM stock_requests WHERE request_number LIKE $1`, [`${P}%`]);
  }

  async function approvedRequest(n: string): Promise<string> {
    const [r] = await q(
      `INSERT INTO stock_requests (request_number, status, requester_user, van_store_number, source_store_number)
       VALUES ($1, 'approved', $2, 'V1', 'MAIN') RETURNING id`,
      [`${P}-${n}`, REQUESTER],
    );
    await q(
      `INSERT INTO stock_request_items (request_id, item_number, item_name, qty_of_unit, base_qty, approved_base_qty)
       VALUES ($1, 'ITEM-1', 'Item', 4, 4, 4)`,
      [r.id],
    );
    return r.id as string;
  }

  function makeService(): StockRequestsService {
    const svc = Object.create(StockRequestsService.prototype) as Record<string, unknown>;
    svc.repo = ds.getRepository('StockRequest');
    svc.reps = { findOne: async () => null };
    svc.repScope = { assertCanSeeRep: async () => undefined };
    svc.notifications = { notifyUser: async () => undefined };
    svc.events = { emit: () => undefined };
    svc.assertCan = async () => undefined;
    // The outside voucher in these tests does not exist; its own checks are not under test.
    svc.assertTransferFits = async () => undefined;
    svc.vouchers = {
      create: async () => {
        await new Promise((r) => setTimeout(r, 20));
        if (failNextVoucher) {
          failNextVoucher = false;
          throw new Error('voucher refused');
        }
        const n = `TRF-${P}-${vouchersMade.length + 1}`;
        vouchersMade.push(n);
        return { voucherNumber: n };
      },
    };
    return svc as unknown as StockRequestsService;
  }

  const rep = { sub: REQUESTER } as never;
  const office = { sub: 'office' } as never;
  const officeTransfer = { userCode: 'admin', transactions: [] } as never;
  const statusOf = async (id: string) =>
    (await q(`SELECT status, transfer_voucher_number, transferred_at, received_at FROM stock_requests WHERE id = $1`, [id]))[0];

  beforeAll(async () => {
    ds = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: parseInt(process.env.DB_PORT ?? '5432', 10),
      username: process.env.DB_USERNAME ?? 'cashvan',
      password: process.env.DB_PASSWORD ?? 'cashvan',
      database: process.env.DB_NAME as string,
      entities: [__dirname + '/../../**/*.entity.{ts,js}'],
      synchronize: false,
    });
    await ds.initialize();
  }, 120_000);

  beforeEach(async () => {
    await purge();
    vouchersMade = [];
    failNextVoucher = false;
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await purge();
    await ds.destroy();
  });

  it('the salesman cannot confirm before the office transfers — and nothing moves', async () => {
    const id = await approvedRequest('A');
    const svc = makeService();

    await expect(svc.markReceived(id, rep)).rejects.toThrow(/لم يتم تحويل/);
    expect(vouchersMade).toEqual([]);
    expect((await statusOf(id)).status).toBe('approved');
  });

  it('transfer moves the goods, then the confirmation moves nothing more', async () => {
    const id = await approvedRequest('B');
    const svc = makeService();

    await svc.fulfilWithTransfer(id, officeTransfer, office);
    let row = await statusOf(id);
    expect(row.status).toBe('transferred');
    expect(row.transfer_voucher_number).toBe(`TRF-${P}-1`);
    expect(row.transferred_at).not.toBeNull();
    expect(row.received_at).toBeNull();

    await svc.markReceived(id, rep);
    row = await statusOf(id);
    expect(row.status).toBe('received');
    expect(row.received_at).not.toBeNull();
    expect(vouchersMade).toEqual([`TRF-${P}-1`]);
  });

  it('a repeated confirmation (offline retry) answers with the confirmed request', async () => {
    const id = await approvedRequest('C');
    const svc = makeService();
    await svc.fulfilWithTransfer(id, officeTransfer, office);

    const results = await Promise.all([svc.markReceived(id, rep), svc.markReceived(id, rep)]);
    expect(results.map((r) => r.status)).toEqual(['received', 'received']);
    expect(vouchersMade).toHaveLength(1);
  });

  it('two office transfers at the same moment load it once', async () => {
    const id = await approvedRequest('D');
    const svc = makeService();

    const results = await Promise.allSettled([
      svc.fulfilWithTransfer(id, officeTransfer, office),
      svc.fulfilWithTransfer(id, officeTransfer, office),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(vouchersMade).toHaveLength(1);
    const row = await statusOf(id);
    expect(row).toMatchObject({ status: 'transferred', transfer_voucher_number: vouchersMade[0] });
  });

  it('opens the request again when the transfer itself fails', async () => {
    const id = await approvedRequest('E');
    const svc = makeService();
    failNextVoucher = true;

    await expect(svc.fulfilWithTransfer(id, officeTransfer, office)).rejects.toThrow(/voucher refused/);
    const row = await statusOf(id);
    expect(row.status).toBe('approved');
    expect(row.transferred_at).toBeNull();

    await svc.fulfilWithTransfer(id, officeTransfer, office);
    expect(vouchersMade).toHaveLength(1);
  });

  it('an outside transfer linked to the request also waits for the confirmation', async () => {
    const id = await approvedRequest('F');
    const svc = makeService();

    await svc.attachTransfer(id, 'TRF-OUTSIDE', office);
    expect(await statusOf(id)).toMatchObject({ status: 'transferred', transfer_voucher_number: 'TRF-OUTSIDE' });
    await expect(svc.attachTransfer(id, 'TRF-OTHER', office)).rejects.toThrow(/already loaded/);
    await expect(svc.fulfilWithTransfer(id, officeTransfer, office)).rejects.toThrow(/already loaded/);
    expect(vouchersMade).toEqual([]);
  });
});
