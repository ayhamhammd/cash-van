import { mergeCustomerPrices } from './store-app-prices.service';

describe('store-app customer prices (§12)', () => {
  it("prefers the customer's own price over their price list, per SKU", () => {
    const out = mergeCustomerPrices(
      [{ skuCode: '323', erpSkuId: 'e-323', fils: 1500, source: 'customer_price' }],
      [
        { skuCode: '323', erpSkuId: 'e-323', fils: 1600, source: 'price_list' },
        { skuCode: '400', erpSkuId: null, fils: 2250, source: 'price_list' },
      ],
    );
    expect(out).toEqual([
      { skuCode: '323', erpSkuId: 'e-323', unitPrice: 1.5, source: 'customer_price' },
      { skuCode: '400', erpSkuId: null, unitPrice: 2.25, source: 'price_list' },
    ]);
  });

  it('drops zero prices and empty SKUs', () => {
    expect(
      mergeCustomerPrices([], [
        { skuCode: ' ', erpSkuId: null, fils: 1000, source: 'price_list' },
        { skuCode: '9', erpSkuId: null, fils: 0, source: 'price_list' },
      ]),
    ).toEqual([]);
  });
});
