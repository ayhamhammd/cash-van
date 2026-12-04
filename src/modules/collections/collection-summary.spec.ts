import { Between, In, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';

import { CollectionsService } from './collections.service';

/* eslint-disable @typescript-eslint/no-explicit-any -- hand-built service */

/**
 * The collections screen's totals cover the rows its table shows.
 *
 * They were one fixed day while the table listed every collection the filters
 * allowed, so the strip read "today: 0" over a page of September collections.
 * The summary now takes the list's own range, rep and method.
 */
function makeSvc() {
  const find = jest.fn().mockResolvedValue([]);
  const qb: any = {
    select: () => qb,
    where: () => qb,
    andWhere: () => qb,
    innerJoin: () => qb,
    getRawOne: async () => ({ sum: '0' }),
  };
  const svc = new (CollectionsService as any)(
    { find },
    { createQueryBuilder: () => qb },
    {},
    {},
    {},
    { emit: jest.fn() },
  ) as CollectionsService;
  return { svc, find };
}

describe('CollectionsService.summary — follows the list filters', () => {
  it('without a range it is the one day, as before', async () => {
    const { svc, find } = makeSvc();
    await svc.summary('2026-12-04', null);
    expect(find.mock.calls[0][0].where.collectedAt).toEqual(
      Between(new Date('2026-12-04T00:00:00.000Z'), new Date('2026-12-04T23:59:59.999Z')),
    );
  });

  it('takes the list range, open at either end', async () => {
    const { svc, find } = makeSvc();
    const from = '2026-11-30T21:00:00.000Z';
    const to = '2026-12-04T20:59:59.999Z';
    await svc.summary(undefined, null, { from, to });
    await svc.summary(undefined, null, { from });
    await svc.summary(undefined, null, { to });
    expect(find.mock.calls[0][0].where.collectedAt).toEqual(Between(new Date(from), new Date(to)));
    expect(find.mock.calls[1][0].where.collectedAt).toEqual(MoreThanOrEqual(new Date(from)));
    expect(find.mock.calls[2][0].where.collectedAt).toEqual(LessThanOrEqual(new Date(to)));
  });

  it('a rep filter narrows the scope and never widens it', async () => {
    const { svc, find } = makeSvc();
    await svc.summary(undefined, null, { repId: 'r1' });
    await svc.summary(undefined, ['r1', 'r2'], { repId: 'r2' });
    await svc.summary(undefined, ['r1'], { repId: 'r9' });
    expect(find.mock.calls[0][0].where.repId).toEqual(In(['r1']));
    expect(find.mock.calls[1][0].where.repId).toEqual(In(['r2']));
    expect(find.mock.calls[2][0].where.repId).toEqual(In([]));
  });

  it('filters by method, and ignores a method it does not know', async () => {
    const { svc, find } = makeSvc();
    await svc.summary(undefined, null, { method: 'cheque' });
    await svc.summary(undefined, null, { method: 'bitcoin' });
    expect(find.mock.calls[0][0].where.method).toBe('cheque');
    expect(find.mock.calls[1][0].where.method).toBeUndefined();
  });

  it('refuses a date it cannot read', async () => {
    const { svc } = makeSvc();
    await expect(svc.summary(undefined, null, { from: 'yesterday' })).rejects.toThrow('from is not a date');
  });
});
