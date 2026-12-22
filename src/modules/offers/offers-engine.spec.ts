import { OffersEngineService } from './offers-engine.service';
import type { Offer } from './entities/offer.entity';
import {
  offerPaymentTypes,
  paymentTypeOf,
  type OfferPaymentType,
  type PaymentType,
} from './offers.types';
import { normalizeTriggerPayment } from './offers.service';

/**
 * Pure-ish unit tests for the discount engine. Repositories are mocked so the
 * tests exercise the payment-method + static/dynamic math, not the DB.
 * Items: A = 1000 fils, B = 500 fils, both tax-free.
 */
describe('OffersEngineService', () => {
  const items = [
    { itemNumber: 'A', price: 1000, taxPercentage: '0', name: 'A', nameEn: 'A' },
    { itemNumber: 'B', price: 500, taxPercentage: '0', name: 'B', nameEn: 'B' },
  ];

  const chain = {
    where: () => chain,
    andWhere: () => chain,
    getCount: async () => 0,
  };

  function makeEngine(
    offers: Partial<Offer>[],
    taxCalcMethod: 'INCLUSIVE' | 'EXCLUSIVE' = 'EXCLUSIVE',
    itemList: typeof items = items,
    customer: { customerNumber: string; category?: string } | null = null,
  ): OffersEngineService {
    const full = offers.map((o, i) => ({
      id: o.id ?? `off-${i}`,
      name: o.name ?? `offer ${i}`,
      description: null,
      type: o.type ?? 'PAYMENT_METHOD_DISCOUNT',
      trigger: o.trigger ?? {},
      reward: o.reward,
      eligibility: o.eligibility ?? { customerScope: 'ALL' },
      validFrom: null,
      validTo: null,
      daysOfWeek: null,
      timeFrom: null,
      timeTo: null,
      totalRedemptionLimit: o.totalRedemptionLimit ?? null,
      perCustomerLimit: o.perCustomerLimit ?? null,
      priority: o.priority ?? 0,
      stackable: o.stackable ?? false,
      isActive: true,
      redemptionCount: o.redemptionCount ?? 0,
      createdAt: new Date('2026-01-01'),
    })) as unknown as Offer[];

    const offersRepo = { find: jest.fn().mockResolvedValue(full) } as any;
    const redemptionsRepo = { createQueryBuilder: jest.fn(() => chain) } as any;
    const itemsRepo = { find: jest.fn().mockResolvedValue(itemList) } as any;
    const customersRepo = { findOne: jest.fn().mockResolvedValue(customer) } as any;
    const vouchersRepo = { createQueryBuilder: jest.fn(() => chain) } as any;
    const settingsRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 1, taxCalcMethod }),
    } as any;
    const segmentMembersRepo = {
      find: jest.fn().mockResolvedValue([]),
    } as any;

    return new OffersEngineService(
      offersRepo,
      redemptionsRepo,
      itemsRepo,
      customersRepo,
      vouchersRepo,
      settingsRepo,
      segmentMembersRepo,
    );
  }

  const cashStatic5: Partial<Offer> = {
    type: 'PAYMENT_METHOD_DISCOUNT',
    trigger: { paymentCondition: 'CASH' },
    reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 5, mode: 'STATIC' },
  };

  it('applies a static % to EVERY line for a matching CASH payment', async () => {
    const engine = makeEngine([cashStatic5]);
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 4 },
        { itemNumber: 'B', qty: 2 },
      ],
      { paymentMethod: 'CASH' },
    );
    const a = res.lines.find((l) => l.itemNumber === 'A')!;
    const b = res.lines.find((l) => l.itemNumber === 'B')!;
    expect(a.lineDiscountFils).toBe(200); // 4000 × 5%
    expect(b.lineDiscountFils).toBe(50); // 1000 × 5%
    expect(res.totals.lineDiscountFils).toBe(250);
    expect(res.appliedOffers).toHaveLength(1);
  });

  describe('store app (onlyOfferIds, store prices, live ids)', () => {
    const itemOffer: Partial<Offer> = {
      id: 'item10',
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 2, basePercent: 10, mode: 'STATIC' },
    };

    it('only considers the offers the store switched on', async () => {
      const engine = makeEngine([cashStatic5, itemOffer]);
      const res = await engine.evaluate([{ itemNumber: 'A', qty: 4 }], {
        paymentMethod: 'CASH',
        onlyOfferIds: ['item10'],
      });
      expect(res.appliedOffers.map((a) => a.offerId)).toEqual(['item10']);
      expect(res.lines[0].lineDiscountFils).toBe(400); // 4000 × 10%, no 5% cash on top
    });

    it('an empty switched-on list applies nothing', async () => {
      const res = await makeEngine([cashStatic5]).evaluate([{ itemNumber: 'A', qty: 4 }], {
        paymentMethod: 'CASH',
        onlyOfferIds: [],
      });
      expect(res.appliedOffers).toHaveLength(0);
    });

    it('discounts the store price, not VanFlow’s list price', async () => {
      const res = await makeEngine([itemOffer]).evaluate([{ itemNumber: 'A', qty: 2 }], {
        unitPriceFilsByItem: { A: 1100 },
      });
      expect(res.lines[0].unitPriceFils).toBe(1100);
      expect(res.lines[0].lineDiscountFils).toBe(220); // 2200 × 10%
    });

    it('liveOfferIds: a guest gets offers for everyone only', async () => {
      const specific: Partial<Offer> = {
        ...itemOffer,
        id: 'vip',
        eligibility: { customerScope: 'SPECIFIC', customerNumbers: ['C1'] },
      };
      const guest = await makeEngine([cashStatic5, specific]).liveOfferIds(null);
      expect(guest).toEqual(['off-0']);
      const c1 = await makeEngine([cashStatic5, specific], 'EXCLUSIVE', undefined, {
        customerNumber: 'C1',
      }).liveOfferIds('C1');
      expect(c1).toEqual(['off-0', 'vip']);
    });

    it('liveOfferIds drops an offer whose total limit is used up', async () => {
      const used: Partial<Offer> = { ...cashStatic5, totalRedemptionLimit: 3, redemptionCount: 3 };
      expect(await makeEngine([used]).liveOfferIds(null)).toEqual([]);
    });
  });

  it('a SEGMENT offer with no segments and no segmentIds matches NOBODY, not everybody', async () => {
    const seg: Partial<Offer> = {
      ...cashStatic5,
      eligibility: { customerScope: 'SEGMENT' },
    };
    // With a real customer present.
    const withCust = await makeEngine([seg], 'EXCLUSIVE', undefined, {
      customerNumber: 'C1',
      category: 'retail',
    }).evaluate([{ itemNumber: 'A', qty: 4 }], {
      paymentMethod: 'CASH',
      customerNumber: 'C1',
    });
    expect(withCust.appliedOffers).toHaveLength(0);
    // And for an anonymous / walk-in sale with no customer.
    const anon = await makeEngine([seg]).evaluate(
      [{ itemNumber: 'A', qty: 4 }],
      { paymentMethod: 'CASH' },
    );
    expect(anon.appliedOffers).toHaveLength(0);
  });

  it('a legacy SEGMENT offer still matches on customer.category', async () => {
    const seg: Partial<Offer> = {
      ...cashStatic5,
      eligibility: { customerScope: 'SEGMENT', segments: ['retail'] },
    };
    const match = await makeEngine([seg], 'EXCLUSIVE', undefined, {
      customerNumber: 'C1',
      category: 'retail',
    }).evaluate([{ itemNumber: 'A', qty: 4 }], {
      paymentMethod: 'CASH',
      customerNumber: 'C1',
    });
    expect(match.appliedOffers).toHaveLength(1);
    const noMatch = await makeEngine([seg], 'EXCLUSIVE', undefined, {
      customerNumber: 'C2',
      category: 'wholesale',
    }).evaluate([{ itemNumber: 'A', qty: 4 }], {
      paymentMethod: 'CASH',
      customerNumber: 'C2',
    });
    expect(noMatch.appliedOffers).toHaveLength(0);
  });

  it('honours the company tax mode: INCLUSIVE extracts tax, EXCLUSIVE adds it on top', async () => {
    // One unit at 1150 fils, 15% tax.
    const taxed = [
      { itemNumber: 'A', price: 1150, taxPercentage: '15', name: 'A', nameEn: 'A' },
    ];
    const line = [{ itemNumber: 'A', qty: 1 }];

    // INCLUSIVE: 1150 already includes tax → net stays 1150, tax extracted = 150.
    const inc = await makeEngine([], 'INCLUSIVE', taxed).evaluate(line, {});
    expect(inc.totals.taxFils).toBe(150);
    expect(inc.totals.grandTotalFils).toBe(1150);

    // EXCLUSIVE: tax added on top → 1150 + round(172.5)=173.
    const exc = await makeEngine([], 'EXCLUSIVE', taxed).evaluate(line, {});
    expect(exc.totals.taxFils).toBe(173);
    expect(exc.totals.grandTotalFils).toBe(1323);
  });

  it('a cash offer covers cheque and transfer, but not Visa or credit', async () => {
    const engine = makeEngine([cashStatic5]);
    const applied = async (paymentMethod: PaymentType) =>
      (await engine.evaluate([{ itemNumber: 'A', qty: 4 }], { paymentMethod }))
        .appliedOffers.length;
    expect(await applied('CHEQUE')).toBe(1); // CHEQUE = cash
    expect(await applied('TRANSFER')).toBe(1);
    expect(await applied('CARD')).toBe(0); // Visa only when the offer lists it
    expect(await applied('CREDIT')).toBe(0);
  });

  describe('payment types (Visa)', () => {
    const pmd = (paymentTypes: OfferPaymentType[]): Partial<Offer> => ({
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentTypes },
      reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 5, mode: 'STATIC' },
    });
    const itemOffer = (trigger: Record<string, unknown>): Partial<Offer> => ({
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'], ...trigger } as Offer['trigger'],
      reward: { kind: 'ITEM_AMOUNT_DISCOUNT', minQty: 1, baseAmountFils: 100, mode: 'STATIC' },
    });
    const applied = async (offer: Partial<Offer>, paymentMethod: PaymentType) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 2 }], { paymentMethod }))
        .appliedOffers.length;

    it('a cash-only discount does not apply to a Visa sale', async () => {
      expect(await applied(pmd(['CASH']), 'CASH')).toBe(1);
      expect(await applied(pmd(['CASH']), 'CARD')).toBe(0);
    });

    it('a cash + Visa discount applies to both, not to credit', async () => {
      expect(await applied(pmd(['CASH', 'CARD']), 'CASH')).toBe(1);
      expect(await applied(pmd(['CASH', 'CARD']), 'CARD')).toBe(1);
      expect(await applied(pmd(['CASH', 'CARD']), 'CREDIT')).toBe(0);
    });

    it('a Visa-only discount applies only to Visa', async () => {
      expect(await applied(pmd(['CARD']), 'CARD')).toBe(1);
      expect(await applied(pmd(['CARD']), 'CASH')).toBe(0);
      expect(await applied(pmd(['CARD']), 'CHEQUE')).toBe(0);
    });

    it('paymentTypes wins over a stale legacy paymentCondition', async () => {
      const offer = pmd(['CARD']);
      (offer.trigger as Record<string, unknown>).paymentCondition = 'CASH';
      expect(await applied(offer, 'CARD')).toBe(1);
      expect(await applied(offer, 'CASH')).toBe(0);
    });

    it('a discount with no payment types never applies', async () => {
      const offer: Partial<Offer> = { ...pmd(['CASH']), trigger: {} };
      expect(await applied(offer, 'CASH')).toBe(0);
    });

    it('an item offer with no payment gate applies to every type, Visa included', async () => {
      expect(await applied(itemOffer({}), 'CASH')).toBe(1);
      expect(await applied(itemOffer({}), 'CARD')).toBe(1);
      expect(await applied(itemOffer({}), 'CREDIT')).toBe(1);
    });

    it('an item offer gated to legacy CASH leaves Visa out', async () => {
      expect(await applied(itemOffer({ paymentCondition: 'CASH' }), 'CASH')).toBe(1);
      expect(await applied(itemOffer({ paymentCondition: 'CASH' }), 'CARD')).toBe(0);
    });

    it('an item offer listing Visa applies to Visa', async () => {
      expect(await applied(itemOffer({ paymentTypes: ['CASH', 'CARD'] }), 'CARD')).toBe(1);
      expect(await applied(itemOffer({ paymentTypes: ['CASH', 'CARD'] }), 'CREDIT')).toBe(0);
    });
  });

  describe('paymentTypeOf', () => {
    it('credit anywhere makes the sale credit, then Visa, else cash', () => {
      expect(paymentTypeOf(['CASH', 'CREDIT'])).toBe('CREDIT');
      expect(paymentTypeOf(['CARD', 'CREDIT'])).toBe('CREDIT');
      expect(paymentTypeOf(['CASH', 'CARD'])).toBe('CARD');
      expect(paymentTypeOf(['CHEQUE'])).toBe('CASH');
      expect(paymentTypeOf(['TRANSFER'])).toBe('CASH');
      expect(paymentTypeOf([])).toBe('CASH');
      expect(paymentTypeOf([undefined])).toBe('CASH');
    });
  });

  describe('offerPaymentTypes (legacy rows)', () => {
    it('reads paymentTypes first, then the legacy condition', () => {
      expect(offerPaymentTypes({ paymentTypes: ['CARD', 'CASH'] })).toEqual(['CASH', 'CARD']);
      expect(offerPaymentTypes({ paymentCondition: 'CASH' })).toEqual(['CASH']);
      expect(offerPaymentTypes({ paymentCondition: 'CREDIT' })).toEqual(['CREDIT']);
      expect(offerPaymentTypes({})).toBeNull();
      expect(offerPaymentTypes({ paymentTypes: ['BOGUS'] })).toBeNull();
    });
  });

  describe('normalizeTriggerPayment (saved form)', () => {
    it('stores paymentTypes with the legacy condition derived for old phones', () => {
      expect(normalizeTriggerPayment('PAYMENT_METHOD_DISCOUNT', { paymentTypes: ['CASH', 'CARD'] }))
        .toEqual({ paymentTypes: ['CASH', 'CARD'], paymentCondition: 'CASH' });
      expect(normalizeTriggerPayment('PAYMENT_METHOD_DISCOUNT', { paymentTypes: ['CREDIT'] }))
        .toEqual({ paymentTypes: ['CREDIT'], paymentCondition: 'CREDIT' });
      expect(normalizeTriggerPayment('PAYMENT_METHOD_DISCOUNT', { paymentCondition: 'CASH' }))
        .toEqual({ paymentTypes: ['CASH'], paymentCondition: 'CASH' });
    });

    it('a discount keeps an all-types list; an item offer drops it (absent = all)', () => {
      const all = { paymentTypes: ['CASH', 'CARD', 'CREDIT'] };
      expect(normalizeTriggerPayment('PAYMENT_METHOD_DISCOUNT', all).paymentTypes).toEqual([
        'CASH', 'CARD', 'CREDIT',
      ]);
      expect(normalizeTriggerPayment('ITEM_QTY_REWARD', { itemNumbers: ['A'], ...all } as any))
        .toEqual({ itemNumbers: ['A'] });
    });
  });

  it('a CREDIT offer applies only on a CREDIT payment', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CREDIT' },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 10, mode: 'STATIC' },
      },
    ]);
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 1 }], { paymentMethod: 'CASH' }))
        .appliedOffers,
    ).toHaveLength(0);
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 1 }], { paymentMethod: 'CREDIT' }))
        .appliedOffers,
    ).toHaveLength(1);
  });

  it('respects minOrderTotal and minItemCount thresholds', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minOrderTotal: 6000, minItemCount: 5 },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 5, mode: 'STATIC' },
      },
    ]);
    // 4×A = 4000 fils / 4 items → below both thresholds.
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 4 }], { paymentMethod: 'CASH' }))
        .appliedOffers,
    ).toHaveLength(0);
    // 6×A = 6000 fils / 6 items → meets both.
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 6 }], { paymentMethod: 'CASH' }))
        .appliedOffers,
    ).toHaveLength(1);
  });

  it('DYNAMIC discount steps up with item count and caps at maxPercent', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: {
          kind: 'LINE_PERCENT_DISCOUNT',
          basePercent: 10,
          mode: 'DYNAMIC',
          multiplier: 0.5,
          itemsPerStep: 6,
          maxPercent: 25,
        },
      },
    ]);
    // 5 items → floor(5/6)=0 steps → 10%
    const at5 = await engine.evaluate([{ itemNumber: 'A', qty: 5 }], {
      paymentMethod: 'CASH',
    });
    expect(at5.lines[0].lineDiscountFils).toBe(500); // 5000 × 10%
    // 6 items → 1 step → 10%×1.5 = 15%
    const at6 = await engine.evaluate([{ itemNumber: 'A', qty: 6 }], {
      paymentMethod: 'CASH',
    });
    expect(at6.lines[0].lineDiscountFils).toBe(900); // 6000 × 15%
    // 30 items → 5 steps → 35% but capped at 25%
    const at30 = await engine.evaluate([{ itemNumber: 'A', qty: 30 }], {
      paymentMethod: 'CASH',
    });
    expect(at30.lines[0].lineDiscountFils).toBe(7500); // 30000 × 25% (capped)
  });

  it('DYNAMIC anchors the base at minItemCount — base rate at the threshold, +step above', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 10 },
        reward: {
          kind: 'LINE_PERCENT_DISCOUNT',
          basePercent: 3,
          mode: 'DYNAMIC',
          multiplier: 1,
          itemsPerStep: 10,
        },
      },
    ]);
    const pct = async (q: number) =>
      (await engine.evaluate([{ itemNumber: 'A', qty: q }], { paymentMethod: 'CASH' }))
        .lines[0]?.lineDiscountFils ?? 0;
    expect(await pct(10)).toBe(300); // 10 items = threshold → base 3% (NOT 6%)
    expect(await pct(19)).toBe(570); // still in the first block → 3%
    expect(await pct(20)).toBe(1200); // 1 step above → 6%
    expect(await pct(30)).toBe(2700); // 2 steps above → 9%
  });

  /* ----------------------- ITEM_QTY_REWARD ------------------------------ */

  it('ITEM_QTY_REWARD gift surfaces a choice and resolves the rep picks to free lines', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'GIFT', giftItems: ['B'], itemsPerGift: 10 },
    };
    // 22× A → floor(22/10) = 2 gifts; no picks yet → only a choice is surfaced.
    const choiceOnly = await makeEngine([offer]).evaluate([
      { itemNumber: 'A', qty: 22 },
    ]);
    expect(choiceOnly.appliedOffers[0]?.freeItemChoice).toEqual({
      choices: ['B'],
      qty: 2,
    });
    expect(choiceOnly.freeLines).toHaveLength(0);

    // With the rep's pick, B is resolved as a free line (capped at freeQty=2).
    const picked = await makeEngine([offer]).evaluate(
      [{ itemNumber: 'A', qty: 22 }],
      { chosenFreeItems: ['B', 'B', 'B'] },
    );
    expect(picked.freeLines).toEqual([
      { itemNumber: 'B', qty: 1, unitPriceFils: 500, offerId: picked.appliedOffers[0]!.offerId },
      { itemNumber: 'B', qty: 1, unitPriceFils: 500, offerId: picked.appliedOffers[0]!.offerId },
    ]);
  });

  it('ITEM_QTY_REWARD gift = 1 per itemsPerGift bought, capped, none below the first', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'GIFT', giftItems: ['B'], itemsPerGift: 10, maxFreeQty: 5 },
    };
    const free = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }]))
        .appliedOffers[0]?.freeItemChoice?.qty;
    expect(await free(14)).toBe(1); // floor(14/10)
    expect(await free(20)).toBe(2);
    expect(await free(1000)).toBe(5); // floor(1000/10)=100 capped at 5
    expect(
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 9 }]))
        .appliedOffers,
    ).toHaveLength(0); // below itemsPerGift → nothing
  });

  it('ITEM_QTY_REWARD gift grants giftsPerStep gifts per step (buy 10 → 3)', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'GIFT', giftItems: ['B', 'C'], itemsPerGift: 10, giftsPerStep: 3 },
    };
    const free = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }]))
        .appliedOffers[0]?.freeItemChoice?.qty;
    expect(await free(10)).toBe(3); // 1 step × 3
    expect(await free(20)).toBe(6); // 2 steps × 3
    expect(await free(9)).toBeUndefined(); // below the first step → no offer
  });

  it('ITEM_QTY_REWARD gift respects maxFreeQty with giftsPerStep', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'GIFT', giftItems: ['B'], itemsPerGift: 10, giftsPerStep: 3, maxFreeQty: 3 },
    };
    const free = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }]))
        .appliedOffers[0]?.freeItemChoice?.qty;
    expect(await free(10)).toBe(3); // 3, at cap
    expect(await free(50)).toBe(3); // 5 steps × 3 = 15, capped at 3
  });

  it('ITEM_QTY_REWARD discount applies % to the selected items only, above minQty', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 12, basePercent: 10, mode: 'STATIC' },
    };
    // 12× A (12000) + 5× B (untouched). A line gets 10% = 1200; B gets 0.
    const res = await makeEngine([offer]).evaluate([
      { itemNumber: 'A', qty: 12 },
      { itemNumber: 'B', qty: 5 },
    ]);
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(1200);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(0);
    // 11× A → below minQty → nothing.
    expect(
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 11 }])).appliedOffers,
    ).toHaveLength(0);
  });

  it('ITEM_QTY_REWARD counts the COMBINED qty of selected items', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A', 'B'] },
      reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 10, basePercent: 10, mode: 'STATIC' },
    };
    // 6× A + 5× B = 11 ≥ 10 → both A and B lines discounted 10%.
    const res = await makeEngine([offer]).evaluate([
      { itemNumber: 'A', qty: 6 },
      { itemNumber: 'B', qty: 5 },
    ]);
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(600);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(250);
  });

  it('ITEM_AMOUNT_DISCOUNT takes a flat amount off EACH UNIT of the selected items, above minQty', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: { kind: 'ITEM_AMOUNT_DISCOUNT', minQty: 12, baseAmountFils: 200, mode: 'STATIC' },
    };
    // 12× A → 200 off each unit → 2400; B untouched.
    const res = await makeEngine([offer]).evaluate([
      { itemNumber: 'A', qty: 12 },
      { itemNumber: 'B', qty: 5 },
    ]);
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(2400);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(0);
    // 11× A → below minQty → nothing.
    expect(
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 11 }])).appliedOffers,
    ).toHaveLength(0);
  });

  it('ITEM_AMOUNT_DISCOUNT clamps the per-line discount to the line gross', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      // 2000 off each unit, but A is only 1000 → never below zero.
      reward: { kind: 'ITEM_AMOUNT_DISCOUNT', minQty: 1, baseAmountFils: 2000, mode: 'STATIC' },
    };
    const res = await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 3 }]);
    expect(res.lines[0].lineDiscountFils).toBe(3000); // gross, not 6000
    expect(res.lines[0].lineNetFils).toBe(0);
  });

  it('ITEM_AMOUNT_DISCOUNT BUNDLE pays a lump sum per completed group, not per unit', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      // The live "ال دي سلفر" rule: 1.05 JOD off per 2 bought.
      reward: {
        kind: 'ITEM_AMOUNT_DISCOUNT',
        minQty: 2,
        baseAmountFils: 1050,
        mode: 'BUNDLE',
        itemsPerStep: 2,
      },
    };
    const disc = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }])).lines[0]
        ?.lineDiscountFils ?? 0;
    expect(await disc(2)).toBe(1050);
    expect(await disc(3)).toBe(1050); // partial pair earns nothing extra
    expect(await disc(4)).toBe(2100);
    expect(await disc(5)).toBe(2100);
    expect(await disc(6)).toBe(3150);
    // Below minQty the offer does not apply at all.
    expect(
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 1 }])).appliedOffers,
    ).toHaveLength(0);
  });

  it('BUNDLE with minQty 1 pays from the FIRST unit, not the second', async () => {
    // Reported from the field: an offer set to start at 1 paid nothing until the
    // 2nd unit, because groups were counted as floor(qty / itemsPerStep) and so
    // ignored minQty completely.
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: {
        kind: 'ITEM_AMOUNT_DISCOUNT',
        minQty: 1,
        // 400 rather than the live 1050: at qty 1 the line gross is only 1000
        // fils, and the per-line clamp would cap the discount and hide the bug.
        baseAmountFils: 400,
        mode: 'BUNDLE',
        itemsPerStep: 2,
      },
    };
    const disc = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }])).lines[0]
        ?.lineDiscountFils ?? 0;
    expect(await disc(1)).toBe(400); // was 0
    expect(await disc(2)).toBe(400);
    expect(await disc(3)).toBe(800); // one full step past the anchor
    expect(await disc(5)).toBe(1200);
  });

  // `undefined` is unreachable: offers.service.ts rejects a save without minQty.
  // null / 0 can still reach the engine from older rows.
  it.each([[null], [0]])(
    'an offer stored with minQty=%s still applies from the first unit',
    async (bad) => {
      // minQty is required by the type but optional in the DTO, so it can be
      // stored missing — and `qty >= undefined` is false, which silently
      // disabled the offer at EVERY quantity.
      const offer: Partial<Offer> = {
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: {
          kind: 'ITEM_AMOUNT_DISCOUNT',
          minQty: bad as unknown as number,
          baseAmountFils: 300,
          mode: 'STATIC',
        },
      };
      const res = await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 1 }]);
      expect(res.lines[0]?.lineDiscountFils).toBe(300);
    },
  );

  it('minQty 1 applies on a single item for every reward mode', async () => {
    for (const mode of ['STATIC', 'DYNAMIC', 'BUNDLE'] as const) {
      const offer: Partial<Offer> = {
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: {
          kind: 'ITEM_AMOUNT_DISCOUNT',
          minQty: 1,
          baseAmountFils: 300,
          mode,
          itemsPerStep: 2,
          multiplier: 1,
        },
      };
      const res = await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: 1 }]);
      expect(res.lines[0]?.lineDiscountFils).toBe(300);
    }
  });

  it('BUNDLE with minQty 1 and step 1 pays on every unit', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: {
        kind: 'ITEM_AMOUNT_DISCOUNT',
        minQty: 1,
        baseAmountFils: 500,
        mode: 'BUNDLE',
        itemsPerStep: 1,
      },
    };
    const disc = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }])).lines[0]
        ?.lineDiscountFils ?? 0;
    expect(await disc(1)).toBe(500);
    expect(await disc(3)).toBe(1500);
  });

  it('ITEM_AMOUNT_DISCOUNT BUNDLE spreads ONE lump sum across the whole item set', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A', 'B'] },
      reward: {
        kind: 'ITEM_AMOUNT_DISCOUNT',
        minQty: 2,
        baseAmountFils: 400,
        mode: 'BUNDLE',
        itemsPerStep: 2,
      },
    };
    // Combined qty 4 → 2 groups → 800 total, split across the lines (not 800 each).
    const res = await makeEngine([offer]).evaluate([
      { itemNumber: 'A', qty: 2 },
      { itemNumber: 'B', qty: 2 },
    ]);
    expect(res.totals.lineDiscountFils).toBe(800);
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(400);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(400);
  });

  it('a customer-SPECIFIC offer beats a general ALL offer even when its discount is LOWER', async () => {
    // Mirrors the live setup: the same item is covered by a general table offer and
    // a customer-scoped one. The specific offer must win for that customer even
    // though it discounts less, otherwise scoping an offer to a customer is pointless.
    const general: Partial<Offer> = {
      id: 'general',
      name: 'general',
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentCondition: 'CASH' },
      reward: {
        kind: 'TABLE_AMOUNT_DISCOUNT',
        entries: [{ itemNumber: 'A', amountFils: 300 }],
      },
      eligibility: { customerScope: 'ALL' },
    };
    const specific: Partial<Offer> = {
      id: 'specific',
      name: 'specific',
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentCondition: 'CASH' },
      reward: {
        kind: 'TABLE_AMOUNT_DISCOUNT',
        entries: [{ itemNumber: 'A', amountFils: 200 }],
      },
      eligibility: { customerScope: 'SPECIFIC', customerNumbers: ['1370'] },
    };
    const engine = makeEngine([general, specific], 'EXCLUSIVE', items, {
      customerNumber: '1370',
    });
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 2 }], {
      paymentMethod: 'CASH',
      customerNumber: '1370',
    });
    expect(res.lines[0].lineDiscountFils).toBe(400); // 200/unit × 2, NOT 600
    expect(res.appliedOffers.map((o) => o.offerId)).toEqual(['specific']);
  });

  it('a general offer still applies to a customer the specific offer does not target', async () => {
    const general: Partial<Offer> = {
      id: 'general',
      name: 'general',
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentCondition: 'CASH' },
      reward: {
        kind: 'TABLE_AMOUNT_DISCOUNT',
        entries: [{ itemNumber: 'A', amountFils: 300 }],
      },
      eligibility: { customerScope: 'ALL' },
    };
    const specific: Partial<Offer> = {
      id: 'specific',
      name: 'specific',
      type: 'PAYMENT_METHOD_DISCOUNT',
      trigger: { paymentCondition: 'CASH' },
      reward: {
        kind: 'TABLE_AMOUNT_DISCOUNT',
        entries: [{ itemNumber: 'A', amountFils: 200 }],
      },
      eligibility: { customerScope: 'SPECIFIC', customerNumbers: ['1370'] },
    };
    // A different customer → the SPECIFIC offer is filtered out by eligibility.
    const engine = makeEngine([general, specific], 'EXCLUSIVE', items, {
      customerNumber: '9999',
    });
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 2 }], {
      paymentMethod: 'CASH',
      customerNumber: '9999',
    });
    expect(res.lines[0].lineDiscountFils).toBe(600); // 300/unit × 2
    expect(res.appliedOffers.map((o) => o.offerId)).toEqual(['general']);
  });

  it('ITEM_QTY_REWARD with a payment gate only applies on the matching payment', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'], paymentCondition: 'CREDIT' },
      reward: { kind: 'ITEM_AMOUNT_DISCOUNT', minQty: 1, baseAmountFils: 100, mode: 'STATIC' },
    };
    const engine = makeEngine([offer]);
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 2 }], { paymentMethod: 'CREDIT' }))
        .appliedOffers,
    ).toHaveLength(1);
    expect(
      (await engine.evaluate([{ itemNumber: 'A', qty: 2 }], { paymentMethod: 'CASH' }))
        .appliedOffers,
    ).toHaveLength(0);
  });

  it('ITEM_AMOUNT_DISCOUNT DYNAMIC steps the per-unit amount and caps at maxAmountFils', async () => {
    const offer: Partial<Offer> = {
      type: 'ITEM_QTY_REWARD',
      trigger: { itemNumbers: ['A'] },
      reward: {
        kind: 'ITEM_AMOUNT_DISCOUNT',
        minQty: 12,
        baseAmountFils: 100,
        mode: 'DYNAMIC',
        multiplier: 0.5,
        itemsPerStep: 6,
        maxAmountFils: 250,
      },
    };
    const disc = async (q: number) =>
      (await makeEngine([offer]).evaluate([{ itemNumber: 'A', qty: q }])).lines[0]?.lineDiscountFils ?? 0;
    expect(await disc(12)).toBe(1200); // threshold → 100/unit × 12
    expect(await disc(18)).toBe(2700); // 1 step → 150/unit × 18
    expect(await disc(60)).toBe(15000); // 8 steps → 500 capped at 250/unit × 60
  });

  it('an amount and a percent item offer on the same item → the higher fils wins', async () => {
    const engine = makeEngine([
      {
        id: 'amt',
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: { kind: 'ITEM_AMOUNT_DISCOUNT', minQty: 1, baseAmountFils: 300, mode: 'STATIC' },
      },
      {
        id: 'pct',
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 1, basePercent: 10, mode: 'STATIC' },
      },
    ]);
    // A = 1000: 300/unit (amount) beats 100/unit (10%).
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 4 }]);
    expect(res.lines[0].lineDiscountFils).toBe(1200); // 300 × 4
    expect(res.appliedOffers.map((o) => o.offerId)).toEqual(['amt']);
  });

  /* ------------------- PAYMENT_METHOD_DISCOUNT (amount) ------------------ */

  it('LINE_AMOUNT_DISCOUNT takes a fixed amount off EACH UNIT on every line for a matching CASH payment', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_AMOUNT_DISCOUNT', baseAmountFils: 300, mode: 'STATIC' },
      },
    ]);
    // 300 off each UNIT → × line qty, on every line.
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 4 },
        { itemNumber: 'B', qty: 2 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(1200); // 300 × 4
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(600); // 300 × 2
    expect(res.totals.lineDiscountFils).toBe(1800);
  });

  it('LINE_AMOUNT_DISCOUNT clamps the per-line discount to the line gross', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_AMOUNT_DISCOUNT', baseAmountFils: 2000, mode: 'STATIC' },
      },
    ]);
    // 2000/unit × 1 exceeds each line's gross → clamped. A gross = 1000, B gross = 500.
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 1 },
        { itemNumber: 'B', qty: 1 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(1000);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(500);
  });

  it('LINE_AMOUNT_DISCOUNT DYNAMIC steps the per-unit amount and caps at maxAmountFils', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 6 },
        reward: {
          kind: 'LINE_AMOUNT_DISCOUNT',
          baseAmountFils: 100,
          mode: 'DYNAMIC',
          multiplier: 0.5,
          itemsPerStep: 6,
          maxAmountFils: 250,
        },
      },
    ]);
    // Per-unit amount steps with item count, then × line qty (A unit = 1000, no clamp).
    const disc = async (q: number) =>
      (await engine.evaluate([{ itemNumber: 'A', qty: q }], { paymentMethod: 'CASH' }))
        .lines[0]?.lineDiscountFils ?? 0;
    expect(await disc(6)).toBe(600); // per-unit 100 × 6 units
    expect(await disc(12)).toBe(1800); // 1 step → per-unit 150 × 12 units
    expect(await disc(60)).toBe(15000); // per-unit capped 250 × 60 units
  });

  it('LINE_AMOUNT_DISCOUNT caps the per-unit amount at maxPercentOfPrice of each line price', async () => {
    const engine = makeEngine([
      {
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: {
          kind: 'LINE_AMOUNT_DISCOUNT',
          baseAmountFils: 500,
          mode: 'STATIC',
          maxPercentOfPrice: 20,
        },
      },
    ]);
    // Base 500/unit is capped per line at 20% of that line's unit price:
    // A unit 1000 → cap 200/unit; B unit 500 → cap 100/unit.
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 3 },
        { itemNumber: 'B', qty: 2 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(600); // 200 × 3
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(200); // 100 × 2
  });

  it('per line, the higher fils wins between a percent and a per-unit amount payment offer', async () => {
    const engine = makeEngine([
      {
        id: 'pct10',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 10, mode: 'STATIC' },
      },
      {
        id: 'amt80',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_AMOUNT_DISCOUNT', baseAmountFils: 80, mode: 'STATIC' },
      },
    ]);
    // A qty4 gross 4000: 10% = 400 beats amount 80×4 = 320. B qty1 gross 500: amount 80 beats 10% = 50.
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 4 },
        { itemNumber: 'B', qty: 1 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(400);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(80);
    expect(res.appliedOffers.map((o) => o.offerId).sort()).toEqual(['amt80', 'pct10']);
  });

  /* ---------------- conflict resolution (max within, sum across) ---------- */

  it('two payment-method offers conflict → only the HIGHEST % applies', async () => {
    const engine = makeEngine([
      {
        id: 'big',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 20, mode: 'STATIC' },
      },
      {
        id: 'small',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 5, mode: 'STATIC' },
      },
    ]);
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 10 }], {
      paymentMethod: 'CASH',
    });
    expect(res.appliedOffers).toHaveLength(1);
    expect(res.appliedOffers[0].offerId).toBe('big');
    expect(res.totals.lineDiscountFils).toBe(2000); // 20% of 10000, the 5% is dropped
  });

  it('two item offers on the same item → only the HIGHEST % applies', async () => {
    const engine = makeEngine([
      {
        id: 'i8',
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 1, basePercent: 8, mode: 'STATIC' },
      },
      {
        id: 'i3',
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 1, basePercent: 3, mode: 'STATIC' },
      },
    ]);
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 10 }]);
    expect(res.lines[0].lineDiscountFils).toBe(800); // 8% of 10000, not 11%
    expect(res.appliedOffers.map((o) => o.offerId)).toEqual(['i8']);
  });

  it('payment-method + item discount on the same line ADD together', async () => {
    const engine = makeEngine([
      {
        id: 'pay10',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH' },
        reward: { kind: 'LINE_PERCENT_DISCOUNT', basePercent: 10, mode: 'STATIC' },
      },
      {
        id: 'item5',
        type: 'ITEM_QTY_REWARD',
        trigger: { itemNumbers: ['A'] },
        reward: { kind: 'ITEM_PERCENT_DISCOUNT', minQty: 1, basePercent: 5, mode: 'STATIC' },
      },
    ]);
    // A is covered by both (10% + 5% = 15%); B only by payment (10%).
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 10 },
        { itemNumber: 'B', qty: 10 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(1500); // 15% of 10000
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(500); // 10% of 5000
    expect(res.appliedOffers.map((o) => o.offerId).sort()).toEqual(['item5', 'pay10']);
    // Per-line attribution: A carries both contributing offers; B only the payment one.
    const aLine = res.lines.find((l) => l.itemNumber === 'A')!;
    expect(aLine.offers.map((o) => ({ offerId: o.offerId, pct: o.pct, discountFils: o.discountFils })).sort((x, y) => x.offerId.localeCompare(y.offerId))).toEqual([
      { offerId: 'item5', pct: 5, discountFils: 500 },
      { offerId: 'pay10', pct: 10, discountFils: 1000 },
    ]);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.offers).toEqual([
      { offerId: 'pay10', name: expect.any(String), pct: 10, discountFils: 500 },
    ]);
  });

  /* -------- quantity bands (min..max) + per-item "dynamic" tables --------- */

  it('a quantity band applies only when the order count is inside [min, max]', async () => {
    // Two non-overlapping banded CASH offers: 1–49 → 100/unit, 50–99 → 200/unit.
    const engine = makeEngine([
      {
        id: 'band1',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 1, maxItemCount: 49 },
        reward: { kind: 'LINE_AMOUNT_DISCOUNT', baseAmountFils: 100, mode: 'STATIC' },
      },
      {
        id: 'band2',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 50, maxItemCount: 99 },
        reward: { kind: 'LINE_AMOUNT_DISCOUNT', baseAmountFils: 200, mode: 'STATIC' },
      },
    ]);
    // 49 units → only band1 (100/unit).
    const at49 = await engine.evaluate([{ itemNumber: 'A', qty: 49 }], {
      paymentMethod: 'CASH',
    });
    expect(at49.appliedOffers.map((o) => o.offerId)).toEqual(['band1']);
    expect(at49.lines[0].lineDiscountFils).toBe(4900); // 100 × 49
    // 50 units → only band2 (200/unit); band1's ceiling excludes it.
    const at50 = await engine.evaluate([{ itemNumber: 'A', qty: 50 }], {
      paymentMethod: 'CASH',
    });
    expect(at50.appliedOffers.map((o) => o.offerId)).toEqual(['band2']);
    expect(at50.lines[0].lineDiscountFils).toBe(10000); // 200 × 50
    // 100 units → above both bands → nothing.
    const at100 = await engine.evaluate([{ itemNumber: 'A', qty: 100 }], {
      paymentMethod: 'CASH',
    });
    expect(at100.appliedOffers).toHaveLength(0);
  });

  it('TABLE_AMOUNT_DISCOUNT gives each listed item its own per-unit amount; unlisted items get nothing', async () => {
    const engine = makeEngine([
      {
        id: 'tbl',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 50, maxItemCount: 99 },
        reward: {
          kind: 'TABLE_AMOUNT_DISCOUNT',
          entries: [{ itemNumber: 'A', amountFils: 110 }],
        },
      },
    ]);
    // 50× A + 5× B = 55 in band. A listed (110/unit), B unlisted → 0.
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 50 },
        { itemNumber: 'B', qty: 5 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(5500); // 110 × 50
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(0);
    // Below the band floor → the whole offer is inert.
    const below = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 40 },
        { itemNumber: 'B', qty: 5 },
      ],
      { paymentMethod: 'CASH' },
    );
    expect(below.appliedOffers).toHaveLength(0);
  });

  it('TABLE_PERCENT_DISCOUNT gives each listed item its own % off', async () => {
    const engine = makeEngine([
      {
        id: 'tblp',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 1, maxItemCount: 99 },
        reward: {
          kind: 'TABLE_PERCENT_DISCOUNT',
          entries: [
            { itemNumber: 'A', percent: 10 },
            { itemNumber: 'B', percent: 20 },
          ],
        },
      },
    ]);
    const res = await engine.evaluate(
      [
        { itemNumber: 'A', qty: 50 }, // gross 50000 × 10% = 5000
        { itemNumber: 'B', qty: 10 }, // gross 5000 × 20% = 1000
      ],
      { paymentMethod: 'CASH' },
    );
    expect(res.lines.find((l) => l.itemNumber === 'A')!.lineDiscountFils).toBe(5000);
    expect(res.lines.find((l) => l.itemNumber === 'B')!.lineDiscountFils).toBe(1000);
  });

  it('TABLE_AMOUNT_DISCOUNT caps a per-item amount at maxPercentOfPrice of the line price', async () => {
    const engine = makeEngine([
      {
        id: 'tblcap',
        type: 'PAYMENT_METHOD_DISCOUNT',
        trigger: { paymentCondition: 'CASH', minItemCount: 1, maxItemCount: 99 },
        reward: {
          kind: 'TABLE_AMOUNT_DISCOUNT',
          // 500/unit but capped at 20% of A's 1000 price → 200/unit.
          entries: [{ itemNumber: 'A', amountFils: 500, maxPercentOfPrice: 20 }],
        },
      },
    ]);
    const res = await engine.evaluate([{ itemNumber: 'A', qty: 50 }], {
      paymentMethod: 'CASH',
    });
    expect(res.lines[0].lineDiscountFils).toBe(10000); // 200 × 50
  });

  describe('offers for named salesmen (BE-5)', () => {
    const repOffer: Partial<Offer> = {
      ...cashStatic5,
      eligibility: { customerScope: 'ALL', repIds: ['rep-31fb'] },
    };
    const customer = { customerNumber: 'C-1', repId: 'rep-other' } as unknown as {
      customerNumber: string;
    };

    it('applies for the selling rep even when the shop is another rep\'s', async () => {
      const engine = makeEngine([repOffer], 'EXCLUSIVE', items, customer);
      const res = await engine.evaluate([{ itemNumber: 'A', qty: 1 }], {
        customerNumber: 'C-1',
        repId: 'rep-31fb',
        paymentMethod: 'CASH',
      });
      expect(res.appliedOffers).toHaveLength(1);
    });

    it('does not apply for another rep', async () => {
      const engine = makeEngine([repOffer], 'EXCLUSIVE', items, customer);
      const res = await engine.evaluate([{ itemNumber: 'A', qty: 1 }], {
        customerNumber: 'C-1',
        repId: 'rep-x',
        paymentMethod: 'CASH',
      });
      expect(res.appliedOffers).toHaveLength(0);
    });
  });
});

