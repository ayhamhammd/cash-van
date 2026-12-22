import { isReturnSourceLookup, returnLineStore } from './return-source';

describe('isReturnSourceLookup', () => {
  it('is the picker query: one customer, SALE only', () => {
    expect(isReturnSourceLookup({ transKind: 'SALE', customerNumber: '289' })).toBe(true);
  });
  it('is not a list of every customer or of other kinds', () => {
    expect(isReturnSourceLookup({ transKind: 'SALE' })).toBe(false);
    expect(isReturnSourceLookup({ transKind: 'SALE', customerNumber: '  ' })).toBe(false);
    expect(isReturnSourceLookup({ transKind: 'RETURN', customerNumber: '289' })).toBe(false);
    expect(isReturnSourceLookup({ transKind: 'SALE,RETURN', customerNumber: '289' })).toBe(false);
    expect(isReturnSourceLookup({ customerNumber: '289' })).toBe(false);
  });
});

describe('returnLineStore', () => {
  it("the rep's own sale goes back to the store it left from", () => {
    expect(
      returnLineStore({ saleStore: '101', lineStore: '101', saleUserCode: '101', returnUserCode: '101' }),
    ).toBe('101');
  });
  it("another rep's sale goes into the returning rep's van", () => {
    expect(
      returnLineStore({ saleStore: '101', lineStore: '99', saleUserCode: '101', returnUserCode: '99' }),
    ).toBe('99');
  });
  it('an office return without a store keeps the sale store', () => {
    expect(
      returnLineStore({ saleStore: '101', lineStore: null, saleUserCode: '101', returnUserCode: '1' }),
    ).toBe('101');
    expect(
      returnLineStore({ saleStore: '101', lineStore: undefined, saleUserCode: '101', returnUserCode: undefined }),
    ).toBe('101');
  });
});
