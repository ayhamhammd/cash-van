import { VouchersService } from './vouchers.service';
import type { CreateVoucherDto } from './dto/create-voucher.dto';
import type { EvaluationContext } from '../offers/offers.types';

/**
 * BE-5: the offers baked into a saved sale are matched against the SELLING rep.
 *
 * An offer limited to named salesmen stores their rep record ids (reps.id). The
 * save path used to evaluate without a rep, so the engine fell back to the
 * customer's own rep: the seller's offer was missed whenever the shop belonged
 * to someone else. The phone matches on the seller, so the two disagreed.
 */
interface Svc {
  applyOffers(dto: CreateVoucherDto): Promise<unknown>;
}

function service(repByUser: Record<string, string>) {
  const seen: EvaluationContext[] = [];
  const svc = Object.create(VouchersService.prototype) as unknown as Svc;
  Object.defineProperty(svc, 'offersEngine', {
    value: {
      evaluate: async (_cart: unknown, ctx: EvaluationContext) => {
        seen.push(ctx);
        return { appliedOffers: [], lines: [], freeLines: [], totals: {} };
      },
    },
  });
  // resolveRep: users by userNumber, then reps by userId.
  Object.defineProperty(svc, 'dataSource', {
    value: {
      manager: {
        getRepository: (entity: { name: string }) => ({
          findOne: async ({ where }: { where: Record<string, string> }) => {
            if (entity.name === 'User') {
              return repByUser[where.userNumber] ? { id: `user-${where.userNumber}` } : null;
            }
            const code = where.userId?.replace('user-', '');
            return code && repByUser[code] ? { id: repByUser[code] } : null;
          },
        }),
      },
    },
  });
  return { svc, seen };
}

const sale = (userCode: string): CreateVoucherDto =>
  ({
    transKind: 'SALE',
    userCode,
    customerNumber: 'C-1',
    transactions: [{ itemNumber: 'I-1', itemQty: '2', unitPrice: '1.000' }],
    payments: [{ paymentType: 'CASH', amount: '2.000' }],
  }) as unknown as CreateVoucherDto;

describe('applyOffers — rep-scoped offers use the selling rep (BE-5)', () => {
  it('passes the seller\'s rep record id, not their user id', async () => {
    const { svc, seen } = service({ '103': 'rep-31fb' });
    await svc.applyOffers(sale('103'));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.repId).toBe('rep-31fb');
  });

  it('leaves the rep empty when the user is not a salesman', async () => {
    const { svc, seen } = service({});
    await svc.applyOffers(sale('admin'));
    expect(seen[0]!.repId).toBeNull();
  });
});
