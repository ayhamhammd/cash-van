import { ChequesService } from './cheques.service';
import { Cheque } from './entities/cheque.entity';
import { Collection } from './entities/collection.entity';
import { Rep } from '../reps/entities/rep.entity';

/**
 * BE-2: marking a cheque bounced undoes the receipt.
 *
 * It used to set the cheque's status and nothing else: the receipt stayed
 * confirmed (so the «راجعة» tab was always empty), and the customer kept the
 * lower balance the cheque had bought.
 */
type Row = Record<string, unknown>;

function world(opts: {
  cheques: Row[];
  collection: Row;
  outbox?: Array<{ id: string; status: string }>;
  mirrored?: boolean;
}) {
  const debtMoves: Array<{ customerId: string; jod: string }> = [];
  const outboxUpdates: string[] = [];
  const notify = jest.fn().mockResolvedValue(undefined);

  const repo = (entity: unknown) => {
    if (entity === Cheque) {
      return {
        findOne: async ({ where }: { where: { id: string } }) => opts.cheques.find((c) => c.id === where.id) ?? null,
        find: async ({ where }: { where: { collectionId: string } }) =>
          opts.cheques.filter((c) => c.collectionId === where.collectionId),
        save: async (c: Row) => c,
      };
    }
    if (entity === Collection) {
      return {
        findOne: async () => opts.collection,
        save: async (c: Row) => c,
      };
    }
    if (entity === Rep) return { findOne: async () => ({ id: 'rep-1', userId: 'user-rep-1' }) };
    throw new Error('unexpected repository');
  };
  const em = {
    getRepository: repo,
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('UPDATE customers')) {
        debtMoves.push({ customerId: params[0] as string, jod: params[1] as string });
        return [];
      }
      if (sql.includes('FROM erp_outbox')) return opts.outbox ?? [];
      if (sql.includes('FROM erp_id_map')) return opts.mirrored ? [{ '?column?': 1 }] : [];
      if (sql.includes('UPDATE erp_outbox')) {
        outboxUpdates.push(params[0] as string);
        return [];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const manager = { ...em, transaction: async <T>(cb: (e: typeof em) => Promise<T>) => cb(em) };
  const svc = new ChequesService(
    { manager } as never,
    { getUserId: () => 'admin-1' } as never,
    {} as never,
    {} as never,
    { notifyUser: notify } as never,
  );
  return { svc, debtMoves, outboxUpdates, notify };
}

const cheque = (over: Row = {}): Row => ({
  id: 'ch-1', collectionId: 'col-1', chequeNumber: '4893', amount: 250_000, status: 'pending', ...over,
});
const receipt = (over: Row = {}): Row => ({
  id: 'col-1', customerId: 'cust-1', repId: 'rep-1', amount: 250_000, method: 'cheque', status: 'confirmed', ...over,
});

describe('ChequesService.markBounced (BE-2)', () => {
  it('bounces the receipt and puts the amount back on the customer', async () => {
    const col = receipt();
    const w = world({ cheques: [cheque()], collection: col, outbox: [{ id: 'o1', status: 'posted' }] });
    const res = await w.svc.markBounced('ch-1');
    expect(res.status).toBe('bounced');
    expect(col.status).toBe('bounced');
    expect(w.debtMoves).toEqual([{ customerId: 'cust-1', jod: '250.000' }]);
    expect(res.bounce).toEqual({ alreadyBounced: false, collectionBounced: true, reversedFils: 250_000, erp: 'posted' });
    expect(w.notify).toHaveBeenCalledWith('user-rep-1', expect.objectContaining({ kind: 'cheque.bounced', refId: 'col-1' }));
  });

  it('a second call changes nothing', async () => {
    const w = world({ cheques: [cheque({ status: 'bounced' })], collection: receipt({ status: 'bounced' }) });
    const res = await w.svc.markBounced('ch-1');
    expect(res.bounce.alreadyBounced).toBe(true);
    expect(w.debtMoves).toHaveLength(0);
    expect(w.notify).not.toHaveBeenCalled();
  });

  it('stops a receipt the ERP has not taken yet', async () => {
    const w = world({ cheques: [cheque()], collection: receipt(), outbox: [{ id: 'o1', status: 'failed' }] });
    const res = await w.svc.markBounced('ch-1');
    expect(res.bounce.erp).toBe('not_sent');
    expect(w.outboxUpdates).toEqual(['col-1']);
  });

  it('a pending receipt never lowered the debt, so nothing goes back', async () => {
    const col = receipt({ status: 'pending' });
    const w = world({ cheques: [cheque()], collection: col });
    const res = await w.svc.markBounced('ch-1');
    expect(col.status).toBe('bounced');
    expect(w.debtMoves).toHaveLength(0);
    expect(res.bounce.reversedFils).toBe(0);
  });

  it('one cheque of two: only its amount goes back and the receipt stays', async () => {
    const col = receipt({ amount: 400_000 });
    const w = world({
      cheques: [cheque({ amount: 150_000 }), cheque({ id: 'ch-2', amount: 250_000 })],
      collection: col,
      outbox: [{ id: 'o1', status: 'posted' }],
    });
    const res = await w.svc.markBounced('ch-1');
    expect(col.status).toBe('confirmed');
    expect(w.debtMoves).toEqual([{ customerId: 'cust-1', jod: '150.000' }]);
    expect(res.bounce).toMatchObject({ collectionBounced: false, erp: 'partial' });
  });
});
