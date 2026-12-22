import { InvoiceTemplatesService } from './invoice-templates.service';

/**
 * APP-4: a template the office pinned to a van is what that van prints.
 *
 * The app asks `resolve` with no branch, so every rep got the global template.
 * The caller's own van now stands in for the branch.
 */
describe('InvoiceTemplatesService.resolve — the salesman\'s van (APP-4)', () => {
  const rows = [
    { id: 'global', documentType: 'VAN_SALE_INVOICE', paperSize: 'THERMAL_80', isDefault: true, branchId: null },
    { id: 'van-103', documentType: 'VAN_SALE_INVOICE', paperSize: 'THERMAL_80', isDefault: false, branchId: 'wh-103' },
  ];

  function service(vanByUser: Record<string, string>) {
    const repo = {
      findOne: async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((r) =>
          Object.entries(where).every(([k, v]) =>
            typeof v === 'object' && v !== null && '_type' in (v as object)
              ? (r as Record<string, unknown>)[k] == null
              : (r as Record<string, unknown>)[k] === v,
          ),
        ) ?? null,
      manager: {
        query: async (_sql: string, [userId]: string[]) =>
          vanByUser[userId] ? [{ van_id: vanByUser[userId] }] : [],
      },
    };
    return new InvoiceTemplatesService(repo as never);
  }

  it('the rep of van 103 prints the template pinned to van 103', async () => {
    const t = await service({ 'u-103': 'wh-103' }).resolve('VAN_SALE_INVOICE' as never, undefined, 'THERMAL_80' as never, 'u-103');
    expect((t as { id: string }).id).toBe('van-103');
  });

  it('another rep still gets the global template', async () => {
    const t = await service({ 'u-104': 'wh-104' }).resolve('VAN_SALE_INVOICE' as never, undefined, 'THERMAL_80' as never, 'u-104');
    expect((t as { id: string }).id).toBe('global');
  });

  it('a branch asked for explicitly wins over the caller\'s van', async () => {
    const t = await service({ 'u-104': 'wh-104' }).resolve('VAN_SALE_INVOICE' as never, 'wh-103', 'THERMAL_80' as never, 'u-104');
    expect((t as { id: string }).id).toBe('van-103');
  });
});
