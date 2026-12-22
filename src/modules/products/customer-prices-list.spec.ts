import { CustomerPricesService } from './customer-prices.service';

/**
 * APP-3: the phone syncs customer prices from this list and prices every pack
 * from one base price, so each row says which pack it is for and its size.
 */
describe('CustomerPricesService.list — pack and size for the phone (APP-3)', () => {
  function service(rows: Array<Record<string, unknown>>) {
    const queries: string[] = [];
    const ds = {
      query: async (sql: string) => {
        queries.push(sql);
        return sql.includes('COUNT(*)') ? [{ n: rows.length }] : rows;
      },
    };
    return { svc: new CustomerPricesService(ds as never, {} as never, {} as never), queries };
  }

  it('a base-unit row is size 1; a pack row carries its pack and size', async () => {
    const { svc, queries } = service([
      { id: 'p1', customerId: 'c1', itemNumber: 'I-1', unitPrice: 900, itemUnitId: null, unitQty: null },
      { id: 'p2', customerId: 'c1', itemNumber: 'I-1', unitPrice: 20000, itemUnitId: 'u-24', unitQty: 24 },
    ]);
    const res = await svc.list({ limit: 500, offset: 0 });
    expect(res.items.map((r) => [r.itemUnitId, r.unitQty, r.unitPrice])).toEqual([
      [null, 1, 900],
      ['u-24', 24, 20000],
    ]);
    expect(queries.some((q) => q.includes('LEFT JOIN item_units iu ON iu.id = cp.item_unit_id'))).toBe(true);
  });

  it('a pack with no size on file is read as size 1, never 0', async () => {
    const { svc } = service([
      { id: 'p3', customerId: 'c1', itemNumber: 'I-2', unitPrice: 500, itemUnitId: 'u-x', unitQty: 0 },
    ]);
    const res = await svc.list({ limit: 500, offset: 0 });
    expect(res.items[0]!.unitQty).toBe(1);
  });
});
