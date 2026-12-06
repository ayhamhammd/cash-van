import { sameKey } from './store-integration.guard';
import { isFreeVoucherLine, storeDiscountFor, storeOrderStatus, storePriceFor, toStoreLines, toVoucherLine } from './store-order-mapping';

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

describe('store order edits and push-back (§8)', () => {
  const original = [
    { erpSkuId: 'e1', skuCode: '161', name: 'Gel', quantity: 4, unitPrice: 1.25, discount: 1 },
    { erpSkuId: 'e2', skuCode: '161-BOX', name: 'Gel box', quantity: 1, unitPrice: 14, discount: 0 },
  ];

  it("scales the store's per-unit discount to the new quantity", () => {
    expect(storeDiscountFor(original, '161', 6)).toBe(1.5);
    expect(storeDiscountFor(original, '161', 2)).toBe(0.5);
  });

  it('gives a SKU the customer never ordered no store discount and no store price', () => {
    expect(storeDiscountFor(original, '999', 3)).toBe(0);
    expect(storePriceFor(original, '999')).toBeNull();
    expect(storePriceFor(original, '161-BOX')).toBe(14);
  });

  it('spots a gift line (fully discounted)', () => {
    expect(isFreeVoucherLine({ itemQty: '2', unitPrice: '1.250', discountValue: '2.500' })).toBe(true);
    expect(isFreeVoucherLine({ itemQty: '2', unitPrice: '1.250', discountValue: '0.500' })).toBe(false);
    expect(isFreeVoucherLine({ itemQty: '2', unitPrice: '0', discountValue: '0' })).toBe(false);
  });

  it("maps voucher lines to the store's SKUs, units included", () => {
    const out = toStoreLines(
      [
        { itemNumber: '161', itemName: 'Gel', itemQty: '6.000', unitPrice: '1.250', discountValue: '1.500' },
        { itemNumber: '161', itemName: 'Gel', itemQty: '1.000', unitPrice: '14.000', discountValue: '0', itemUnitId: 'u-box' },
        { itemNumber: '200', itemName: 'Gift', itemQty: '1.000', unitPrice: '2.000', discountValue: '2.000' },
        { itemNumber: '300', itemName: 'Zero', itemQty: '0', unitPrice: '1', discountValue: '0' },
      ],
      (l) => (l.itemUnitId ? { skuCode: '161-BOX', erpSkuId: 'e2' } : { skuCode: l.itemNumber, erpSkuId: null }),
    );
    expect(out).toEqual([
      { erpSkuId: null, skuCode: '161', name: 'Gel', quantity: 6, unitPrice: 1.25, discount: 1.5, free: false },
      { erpSkuId: 'e2', skuCode: '161-BOX', name: 'Gel', quantity: 1, unitPrice: 14, discount: 0, free: false },
      { erpSkuId: null, skuCode: '200', name: 'Gift', quantity: 1, unitPrice: 2, discount: 2, free: true },
    ]);
  });

  it('reads a sold order as delivered, even one sold before it was confirmed', () => {
    expect(storeOrderStatus({ saleVoucherNumber: 'INV-1', voucher: { isPosted: false, isFulfilled: false, deletedAt: new Date() } })).toBe('DELIVERED');
    expect(storeOrderStatus({ cancelledAt: new Date(), saleVoucherNumber: 'INV-1', voucher: null })).toBe('CANCELLED');
  });
});
