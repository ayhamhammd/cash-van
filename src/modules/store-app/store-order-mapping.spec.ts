import { sameKey } from './store-integration.guard';
import { storeOrderStatus, toVoucherLine } from './store-order-mapping';

describe('store order mapping', () => {
  const line = { erpSkuId: 'sku-1', skuCode: 'A100', name: 'Shampoo', quantity: 2, unitPrice: 1.25, discount: 0.5 };

  it('keeps the store price and quantity, and its discount as the line discount', () => {
    expect(toVoucherLine(line, { itemNumber: 'A100', itemName: 'شامبو' })).toEqual({
      itemNumber: 'A100',
      itemName: 'شامبو',
      itemQty: '2.000',
      unitPrice: '1.250',
      discountValue: '0.500',
    });
  });

  it('carries the unit row for a non-base SKU', () => {
    const out = toVoucherLine(
      { ...line, skuCode: 'A100-BOX', quantity: 1, unitPrice: 14, discount: undefined },
      { itemNumber: 'A100', itemName: 'شامبو', itemUnitId: 'iu-1', unitCode: 'BOX12', unitName: 'كرتونة', unitBaseQty: 12 },
    );
    expect(out).toMatchObject({ itemUnitId: 'iu-1', unitCode: 'BOX12', unitName: 'كرتونة', unitBaseQty: 12, discountValue: '0.000' });
  });

  it('never sends a negative discount', () => {
    expect(toVoucherLine({ ...line, discount: -3 }, { itemNumber: 'A100', itemName: 'x' }).discountValue).toBe('0.000');
  });

  it('reads the status from the voucher', () => {
    const v = (isPosted: boolean, isFulfilled: boolean, deletedAt: Date | null = null) => ({ isPosted, isFulfilled, deletedAt });
    expect(storeOrderStatus({ voucher: v(false, false) })).toBe('RECEIVED');
    expect(storeOrderStatus({ voucher: v(true, false) })).toBe('CONFIRMED');
    expect(storeOrderStatus({ voucher: v(true, true) })).toBe('DELIVERED');
    expect(storeOrderStatus({ voucher: v(false, false, new Date()) })).toBe('CANCELLED');
    expect(storeOrderStatus({ voucher: null })).toBe('CANCELLED');
    expect(storeOrderStatus({ cancelledAt: new Date(), voucher: v(true, false) })).toBe('CANCELLED');
  });
});

describe('integration key', () => {
  it('compares keys in constant time, any length', () => {
    expect(sameKey('vfs_abc', 'vfs_abc')).toBe(true);
    expect(sameKey('vfs_abd', 'vfs_abc')).toBe(false);
    expect(sameKey('short', 'a-much-longer-key')).toBe(false);
  });
});
