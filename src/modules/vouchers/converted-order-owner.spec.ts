import { VouchersService } from './vouchers.service';
import type { CreateVoucherDto } from './dto/create-voucher.dto';

/**
 * BE-3: a pre-order converted to a sale in the office is filed under the order's
 * rep, not the admin who clicked «تحويل إلى بيع».
 */
interface Svc {
  ownConvertedOrderSale(dto: CreateVoucherDto): Promise<void>;
}

function service(role: string, order: { transKind: string; userCode: string } | null) {
  const svc = Object.create(VouchersService.prototype) as unknown as Svc;
  Object.defineProperty(svc, 'userCtx', { value: { get: () => ({ userId: 'u', role }) } });
  Object.defineProperty(svc, 'dataSource', {
    value: {
      getRepository: () => ({
        findOne: async ({ where }: { where: { transKind: string } }) =>
          order && order.transKind === where.transKind ? order : null,
      }),
    },
  });
  return svc;
}

const sale = (over: Partial<CreateVoucherDto> = {}): CreateVoucherDto =>
  ({ transKind: 'SALE', userCode: 'admin', referenceVoucherNumber: 'ORD-103000006', transactions: [], ...over }) as CreateVoucherDto;

describe('ownConvertedOrderSale (BE-3)', () => {
  it('an admin converting a rep\'s order files the sale under the rep', async () => {
    const dto = sale();
    await service('admin', { transKind: 'ORDER', userCode: '103' }).ownConvertedOrderSale(dto);
    expect(dto.userCode).toBe('103');
  });

  it('a manager too', async () => {
    const dto = sale();
    await service('manager', { transKind: 'ORDER', userCode: '103' }).ownConvertedOrderSale(dto);
    expect(dto.userCode).toBe('103');
  });

  it('a salesman\'s own sale keeps the salesman', async () => {
    const dto = sale({ userCode: '104' });
    await service('viewer', { transKind: 'ORDER', userCode: '103' }).ownConvertedOrderSale(dto);
    expect(dto.userCode).toBe('104');
  });

  it('a sale that references no order is left alone', async () => {
    const dto = sale({ referenceVoucherNumber: 'INV-1' });
    await service('admin', null).ownConvertedOrderSale(dto);
    expect(dto.userCode).toBe('admin');
    const plain = sale({ referenceVoucherNumber: undefined });
    await service('admin', { transKind: 'ORDER', userCode: '103' }).ownConvertedOrderSale(plain);
    expect(plain.userCode).toBe('admin');
  });
});
