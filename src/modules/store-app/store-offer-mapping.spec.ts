import { audienceOf, engineCart, itemsPhraseAr, splitItemDiscount, summarizeOfferAr, toStoreOffer, type OfferLike } from './store-offer-mapping';

const names: Record<string, string> = { A: 'مالبورو أحمر', B: 'ونستون أزرق', C: 'كاميل', D: 'ال ام', E: 'كنت' };
const nameOf = (n: string) => names[n] ?? n;

const base: OfferLike = {
  id: 'o1',
  name: 'Offer',
  type: 'ITEM_QTY_REWARD',
  trigger: { itemNumbers: ['A'] },
  reward: { kind: 'GIFT', giftItems: ['B', 'C'], itemsPerGift: 10 },
  eligibility: { customerScope: 'ALL' },
  isActive: true,
};

describe('store offer mapping', () => {
  it('names items in Arabic, shortening long lists', () => {
    expect(itemsPhraseAr(['A'], nameOf)).toBe('مالبورو أحمر');
    expect(itemsPhraseAr(['A', 'B'], nameOf)).toBe('مالبورو أحمر وونستون أزرق');
    expect(itemsPhraseAr(['A', 'B', 'C', 'D', 'E'], nameOf)).toBe('مالبورو أحمر، ونستون أزرق و3 أصناف أخرى');
  });

  it('summarizes a gift offer', () => {
    expect(summarizeOfferAr(base, nameOf)).toBe('اشترِ 10 من مالبورو أحمر واحصل على هدية مجاناً من: ونستون أزرق وكاميل');
  });

  it('summarizes an item quantity discount', () => {
    const o = { ...base, reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 5, basePercent: 3, mode: 'STATIC' } };
    expect(summarizeOfferAr(o, nameOf)).toBe('اشترِ 5 أو أكثر من مالبورو أحمر وخذ خصم 3%');
  });

  it('summarizes a payment-method discount with its conditions', () => {
    const o: OfferLike = {
      ...base,
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentTypes: ['CREDIT'], minOrderTotal: 50000 },
      reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 2, mode: 'STATIC' },
    };
    expect(summarizeOfferAr(o, nameOf)).toBe('خصم 2% على كل الأصناف عند الدفع ذمم، للطلبات من 50 د.أ');
  });

  it('a credit-only offer cannot apply in the app (app orders pay cash)', () => {
    const credit = toStoreOffer({ ...base, type: 'PAYMENT_METHOD_DISCOUNT', trigger: { paymentTypes: ['CREDIT'] }, reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 2 } }, nameOf);
    expect(credit.appliesToApp).toBe(false);
    const cash = toStoreOffer({ ...base, type: 'PAYMENT_METHOD_DISCOUNT', trigger: { paymentTypes: ['CASH', 'CREDIT'] }, reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 2 } }, nameOf);
    expect(cash.appliesToApp).toBe(true);
    // An item offer naming no payment type applies to any, cash included.
    expect(toStoreOffer(base, nameOf).appliesToApp).toBe(true);
    const itemCredit = toStoreOffer({ ...base, trigger: { itemNumbers: ['A'], paymentTypes: ['CREDIT'] } }, nameOf);
    expect(itemCredit.appliesToApp).toBe(false);
  });

  it('any targeting makes the offer TARGETED', () => {
    expect(audienceOf({ customerScope: 'ALL' })).toBe('ALL');
    expect(audienceOf({ customerScope: 'ALL', regionIds: ['r1'] })).toBe('TARGETED');
    expect(audienceOf({ customerScope: 'SPECIFIC', customerNumbers: ['C1'] })).toBe('TARGETED');
  });

  it('keeps trigger items, gift pool and the starting quantity', () => {
    const s = toStoreOffer(base, nameOf);
    expect(s.itemNumbers).toEqual(['A']);
    expect(s.giftItemNumbers).toEqual(['B', 'C']);
    expect(s.minQty).toBe(10);
    expect(s.rewardKind).toBe('GIFT');
  });

  it('merges cartons and pieces of one item into base units at a weighted price', () => {
    const cart = engineCart([
      { key: 'k1', itemNumber: 'A', unitBaseQty: 10, quantity: 1, unitPrice: 30 }, // a carton of 10 at 30
      { key: 'k2', itemNumber: 'A', unitBaseQty: 1, quantity: 5, unitPrice: 3.2 }, // 5 packs at 3.2
    ]);
    expect(cart.lines).toEqual([{ itemNumber: 'A', qty: 15 }]);
    expect(cart.unitPriceFilsByItem.A).toBeCloseTo((30000 + 16000) / 15, 6);
  });

  it('splits an item discount back onto its lines, adding up exactly', () => {
    const lines = [
      { key: 'k1', itemNumber: 'A', unitBaseQty: 10, quantity: 1, unitPrice: 30 },
      { key: 'k2', itemNumber: 'A', unitBaseQty: 1, quantity: 5, unitPrice: 3.2 },
      { key: 'k3', itemNumber: 'B', unitBaseQty: 1, quantity: 1, unitPrice: 1 },
    ];
    const parts = splitItemDiscount(lines, 'A', 4601);
    expect(parts.get('k1')! + parts.get('k2')!).toBeCloseTo(4.601, 6);
    expect(parts.get('k1')).toBe(3.001); // 4601 × 30/46, rounded
    expect(parts.has('k3')).toBe(false);
  });
});
