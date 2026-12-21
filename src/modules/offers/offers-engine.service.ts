import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { roundFils } from '../../common/utils/currency.util';
import { ItemCart } from '../items/entities/item-cart.entity';
import { Customer } from '../customers/entities/customer.entity';
import { VoucherHeader } from '../vouchers/entities/voucher-header.entity';
import { AppSettings } from '../settings/entities/app-settings.entity';
import { Offer } from './entities/offer.entity';
import { OfferRedemption } from './entities/offer-redemption.entity';
import { SegmentCustomer } from '../segments/entities/segment-customer.entity';
import type {
  AppliedOffer,
  CartLineInput,
  EvaluatedLine,
  EvaluationContext,
  EvaluationResult,
  FreeItemSpec,
  FreeLine,
  GiftReward,
  ItemAmountDiscountReward,
  ItemPercentDiscountReward,
  ItemSetTrigger,
  LineAmountDiscountReward,
  LineOfferRef,
  LinePercentDiscountReward,
  OfferEligibility,
  PaymentMethodTrigger,
  PaymentType,
} from './offers.types';
import {
  offerCoversPayment,
  offerPaymentTypes,
  paymentTypeOf,
  type OfferPaymentType,
} from './offers.types';

interface ItemInfo {
  priceFils: number;
  taxPct: number;
  name: string;
}

/**
 * The discount engine. Stateless w.r.t. the cart: given lines + context it loads
 * the active offers and computes per-line discounts. All money is integer fils.
 *
 * Stacking rule: offers are considered in priority order (desc, then oldest
 * first). Stackable offers combine; the first NON-stackable offer that applies
 * ends the chain (nothing applies after it). Schedule, eligibility and limits
 * are all checked before an offer can apply.
 */
/**
 * The reward's minimum quantity, normalized. Absent / 0 / negative all mean
 * "applies from the first unit" — never "never applies".
 */
function minQtyOf(reward: { minQty?: number | null }): number {
  const n = Number(reward.minQty);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

@Injectable()
export class OffersEngineService {
  constructor(
    @InjectRepository(Offer)
    private readonly offersRepo: Repository<Offer>,
    @InjectRepository(OfferRedemption)
    private readonly redemptionsRepo: Repository<OfferRedemption>,
    @InjectRepository(ItemCart)
    private readonly itemsRepo: Repository<ItemCart>,
    @InjectRepository(Customer)
    private readonly customersRepo: Repository<Customer>,
    @InjectRepository(VoucherHeader)
    private readonly vouchersRepo: Repository<VoucherHeader>,
    @InjectRepository(AppSettings)
    private readonly settingsRepo: Repository<AppSettings>,
    @InjectRepository(SegmentCustomer)
    private readonly segmentMembersRepo: Repository<SegmentCustomer>,
  ) {}

  async evaluate(
    lines: CartLineInput[],
    ctx: EvaluationContext = {},
  ): Promise<EvaluationResult> {
    const at = ctx.at ?? new Date();
    const cart = this.toCartMap(lines);
    const itemCount = [...cart.values()].reduce((s, q) => s + q, 0);

    const allOffers = await this.offersRepo.find({
      where: { isActive: true },
      order: { priority: 'DESC', createdAt: 'ASC' },
    });
    const only = ctx.onlyOfferIds ? new Set(ctx.onlyOfferIds) : null;
    const offers = only ? allOffers.filter((o) => only.has(o.id)) : allOffers;

    const itemMap = await this.loadItems(cart, offers);
    const customer = ctx.customerNumber
      ? await this.customersRepo.findOne({
          where: { customerNumber: ctx.customerNumber },
        })
      : null;

    const needsNew = offers.some(
      (o) => o.eligibility?.customerScope === 'NEW_ONLY',
    );
    const isNew =
      needsNew && ctx.customerNumber
        ? await this.isNewCustomer(ctx.customerNumber)
        : false;

    // Resolve the customer's real segment ids ONCE, and only when some active
    // offer actually targets by segment — a single indexed lookup, never per-offer.
    const needsSegments = offers.some(
      (o) => (o.eligibility?.segmentIds?.length ?? 0) > 0,
    );
    const customerSegmentIds =
      needsSegments && customer
        ? new Set(
            (
              await this.segmentMembersRepo.find({
                where: { customerId: customer.id },
                select: { segmentId: true },
              })
            ).map((m) => m.segmentId),
          )
        : new Set<string>();

    const perCustomerCounts = await this.loadPerCustomerCounts(offers, ctx);

    // Working state.
    const work = new Map<
      string,
      {
        qty: number;
        unitPriceFils: number;
        taxPct: number;
        discountFils: number;
        offers: LineOfferRef[];
      }
    >();
    for (const [itemNumber, qty] of cart) {
      const info = itemMap.get(itemNumber);
      const storePrice = ctx.unitPriceFilsByItem?.[itemNumber];
      work.set(itemNumber, {
        qty,
        unitPriceFils: storePrice != null && storePrice >= 0 ? storePrice : (info?.priceFils ?? 0),
        taxPct: info?.taxPct ?? 0,
        discountFils: 0,
        offers: [],
      });
    }
    const subtotalFils = [...work.values()].reduce(
      (s, l) => s + roundFils(l.qty * l.unitPriceFils),
      0,
    );

    const freeLines: FreeLine[] = [];
    const appliedOffers: AppliedOffer[] = [];
    const invoiceDiscountFils = 0; // no invoice-level offers in the current model

    // ── Classify eligible, trigger-satisfied offers by category ────────────────
    // Conflict rule: within a category (payment-method vs item) the HIGHEST
    // discount wins per line; across categories the discounts ADD on the line.
    // One classification for every payment check below — Visa is its own type,
    // not "anything that isn't credit" (todo-tasks/07).
    const payType = paymentTypeOf([ctx.paymentMethod]);
    interface Disc {
      offer: Offer;
      pct: number;
      /**
       * Amount-off per UNIT (fils) for the amount rewards — LINE_AMOUNT_DISCOUNT
       * (all lines) and ITEM_AMOUNT_DISCOUNT (selected lines). undefined = percent.
       */
      amountPerUnitFils?: number;
      /** Amount rewards only: cap the per-unit amount to this % of the line's unit price. */
      maxPercentOfPrice?: number;
      items: Set<string> | null; // null = applies to every line (payment-method)
      /**
       * Per-item discount table (TABLE_*_DISCOUNT, the "dynamic" payment-method
       * offer). When set, this candidate's discount is looked up PER LINE from the
       * item's entry; a line whose itemNumber is absent gets NO discount from it.
       * Overrides the flat `pct`/`amountPerUnitFils` above.
       */
      table?: Map<
        string,
        { pct?: number; amountPerUnitFils?: number; maxPercentOfPrice?: number }
      >;
    }
    const payOffers: Disc[] = [];
    const itemOffers: Disc[] = [];
    const gifts: { offer: Offer; reward: GiftReward; freeQty: number }[] = [];

    for (const offer of offers) {
      if (!this.isWithinSchedule(offer, at)) continue;
      if (!this.isEligible(offer.eligibility, customer, ctx, isNew, customerSegmentIds))
        continue;
      if (
        offer.totalRedemptionLimit != null &&
        offer.redemptionCount >= offer.totalRedemptionLimit
      )
        continue;
      if (
        offer.perCustomerLimit != null &&
        (perCustomerCounts.get(offer.id) ?? 0) >= offer.perCustomerLimit
      )
        continue;

      if (offer.type === 'PAYMENT_METHOD_DISCOUNT') {
        const t = offer.trigger as PaymentMethodTrigger;
        const reward = offer.reward;
        // A payment discount must name its payment types; one that names none
        // (an invalid row) applies to nothing rather than to everything.
        const covered = offerPaymentTypes(t);
        const payOk = covered != null && covered.includes(payType);
        const totalOk = t.minOrderTotal == null || subtotalFils >= t.minOrderTotal;
        const countOk = t.minItemCount == null || itemCount >= t.minItemCount;
        // Quantity band ceiling: the order's total unit count must be within
        // [minItemCount, maxItemCount] for this banded offer to apply. Null max =
        // open-ended (legacy behaviour).
        const maxOk = t.maxItemCount == null || itemCount <= t.maxItemCount;
        if (payOk && totalOk && countOk && maxOk) {
          // Base applies at minItemCount; steps accrue per itemsPerStep above it.
          if (reward?.kind === 'LINE_PERCENT_DISCOUNT') {
            const pct = this.effectivePercent(reward, itemCount, t.minItemCount ?? 0);
            if (pct > 0) payOffers.push({ offer, pct, items: null });
          } else if (reward?.kind === 'LINE_AMOUNT_DISCOUNT') {
            // Amount off PER UNIT, on every line — the amount-off twin of
            // LINE_PERCENT_DISCOUNT (× line qty, like ITEM_AMOUNT_DISCOUNT).
            const amt = this.effectiveAmount(reward, itemCount, t.minItemCount ?? 0);
            if (amt > 0) {
              payOffers.push({
                offer,
                pct: 0,
                amountPerUnitFils: amt,
                maxPercentOfPrice: reward.maxPercentOfPrice,
                items: null,
              });
            }
          } else if (reward?.kind === 'TABLE_AMOUNT_DISCOUNT') {
            // Per-item table ("dynamic"): each listed item gets its own per-unit
            // amount off; unlisted items get nothing (absent from the map).
            const table = new Map<
              string,
              { amountPerUnitFils?: number; maxPercentOfPrice?: number }
            >();
            for (const e of reward.entries ?? []) {
              if (e.amountFils != null && e.amountFils > 0) {
                table.set(e.itemNumber, {
                  amountPerUnitFils: e.amountFils,
                  maxPercentOfPrice: e.maxPercentOfPrice,
                });
              }
            }
            if (table.size) payOffers.push({ offer, pct: 0, items: null, table });
          } else if (reward?.kind === 'TABLE_PERCENT_DISCOUNT') {
            // Per-item table, percentage twin.
            const table = new Map<string, { pct?: number }>();
            for (const e of reward.entries ?? []) {
              if (e.percent != null && e.percent > 0) {
                table.set(e.itemNumber, { pct: Math.min(e.percent, 100) });
              }
            }
            if (table.size) payOffers.push({ offer, pct: 0, items: null, table });
          }
        }
      } else if (offer.type === 'ITEM_QTY_REWARD') {
        const t = offer.trigger as ItemSetTrigger;
        // Optional payment gate: skip the offer unless the sale's payment type is one
        // it lists. No list = every payment type, Visa included.
        if (!offerCoversPayment(offerPaymentTypes(t), payType)) continue;
        const items = t.itemNumbers ?? [];
        const qty = items.reduce((s, n) => s + (cart.get(n) ?? 0), 0);
        const reward = offer.reward;
        if (reward?.kind === 'GIFT') {
          const freeQty = this.giftFreeQty(reward, qty);
          if (freeQty > 0) gifts.push({ offer, reward, freeQty });
        } else if (reward?.kind === 'ITEM_PERCENT_DISCOUNT') {
          if (qty >= reward.minQty) {
            // Base applies at minQty; steps accrue per itemsPerStep above it.
            const pct = this.effectivePercent(reward, qty, reward.minQty ?? 0);
            if (pct > 0) itemOffers.push({ offer, pct, items: new Set(items) });
          }
        } else if (reward?.kind === 'ITEM_AMOUNT_DISCOUNT') {
          if (qty >= reward.minQty) {
            // Same stepping as the percent twin, but the base is fils-per-unit.
            const amt = this.effectiveAmount(reward, qty, reward.minQty ?? 0);
            if (amt > 0) {
              itemOffers.push({
                offer,
                pct: 0,
                amountPerUnitFils: amt,
                maxPercentOfPrice: reward.maxPercentOfPrice,
                items: new Set(items),
              });
            }
          }
        }
      }
    }

    // ── Per line: (best payment + best item discount for that line), clamped ───
    // Discounts can be a percent or a per-unit amount, so the winner is picked PER
    // LINE by the actual fils it yields (a percent and an amount offer compare
    // correctly on the same line).
    const contrib = new Map<string, number>(); // offerId → discount fils contributed
    for (const [itemNumber, l] of work) {
      const gross = roundFils(l.qty * l.unitPriceFils);
      if (gross <= 0) continue;
      // A candidate's discount for this line: per-unit amount → fils × line qty
      // (the per-unit amount first clamped to maxPercentOfPrice of THIS line's unit
      // price, when set); percent → % of gross. Highest fils wins.
      const discFor = (c: Disc): number => {
        // Per-item table candidates resolve their value from THIS line's entry;
        // a line not listed in the table contributes nothing from this offer.
        let pct = c.pct;
        let amountPerUnitFils = c.amountPerUnitFils;
        let maxPercentOfPrice = c.maxPercentOfPrice;
        if (c.table) {
          const entry = c.table.get(itemNumber);
          if (!entry) return 0;
          pct = entry.pct ?? 0;
          amountPerUnitFils = entry.amountPerUnitFils;
          maxPercentOfPrice = entry.maxPercentOfPrice;
        }
        if (amountPerUnitFils != null) {
          let perUnit = amountPerUnitFils;
          if (maxPercentOfPrice != null) {
            const cap = roundFils((l.unitPriceFils * maxPercentOfPrice) / 100);
            if (cap < perUnit) perUnit = cap;
          }
          return roundFils(l.qty * perUnit);
        }
        return roundFils((gross * pct) / 100);
      };
      let bestPay: Disc | null = null;
      let bestPayFils = 0;
      let bestPayRank = -1;
      for (const c of payOffers) {
        const d = discFor(c);
        const rank = this.scopeRank(c.offer);
        if (!bestPay || rank > bestPayRank || (rank === bestPayRank && d > bestPayFils)) {
          bestPay = c;
          bestPayFils = d;
          bestPayRank = rank;
        }
      }
      let bestItem: Disc | null = null;
      let bestItemFils = 0;
      let bestItemRank = -1;
      for (const c of itemOffers) {
        if (!c.items!.has(itemNumber)) continue;
        const d = discFor(c);
        const rank = this.scopeRank(c.offer);
        if (!bestItem || rank > bestItemRank || (rank === bestItemRank && d > bestItemFils)) {
          bestItem = c;
          bestItemFils = d;
          bestItemRank = rank;
        }
      }
      let payFils = bestPay ? bestPayFils : 0;
      let itemFils = bestItem ? bestItemFils : 0;
      if (payFils > gross) payFils = gross;
      if (payFils + itemFils > gross) itemFils = gross - payFils; // never below 0
      l.discountFils = payFils + itemFils;
      if (bestPay && payFils > 0) {
        contrib.set(bestPay.offer.id, (contrib.get(bestPay.offer.id) ?? 0) + payFils);
        l.offers.push({
          offerId: bestPay.offer.id,
          name: bestPay.offer.name,
          pct: bestPay.pct,
          discountFils: payFils,
        });
      }
      if (bestItem && itemFils > 0) {
        contrib.set(bestItem.offer.id, (contrib.get(bestItem.offer.id) ?? 0) + itemFils);
        l.offers.push({
          offerId: bestItem.offer.id,
          name: bestItem.offer.name,
          pct: bestItem.pct,
          discountFils: itemFils,
        });
      }
    }

    // ── Gifts → free lines (rep picks resolved from chosenFreeItems) ───────────
    const giftValue = new Map<string, number>();
    for (const g of gifts) {
      const picks = (ctx.chosenFreeItems ?? [])
        .filter((i) => g.reward.giftItems.includes(i))
        .slice(0, g.freeQty);
      for (const itemNumber of picks) {
        const priceFils = itemMap.get(itemNumber)?.priceFils ?? 0;
        freeLines.push({ itemNumber, qty: 1, unitPriceFils: priceFils, offerId: g.offer.id });
        giftValue.set(g.offer.id, (giftValue.get(g.offer.id) ?? 0) + priceFils);
      }
    }

    // ── Applied-offers summary (discount contributors + gift offers) ───────────
    const appliedIds = new Set<string>([
      ...contrib.keys(),
      ...gifts.map((g) => g.offer.id),
    ]);
    for (const offer of offers) {
      if (!appliedIds.has(offer.id)) continue;
      const gift = gifts.find((g) => g.offer.id === offer.id);
      const picked = gift
        ? (ctx.chosenFreeItems ?? [])
            .filter((i) => gift.reward.giftItems.includes(i))
            .slice(0, gift.freeQty)
            .map((itemNumber) => ({ itemNumber, qty: 1 }))
        : [];
      appliedOffers.push({
        offerId: offer.id,
        name: offer.name,
        type: offer.type,
        summary: this.summarize(offer),
        discountFils: (contrib.get(offer.id) ?? 0) + (giftValue.get(offer.id) ?? 0),
        freeItems: picked,
        freeItemChoice: gift
          ? { choices: gift.reward.giftItems, qty: gift.freeQty }
          : undefined,
      });
    }

    // Honour the company tax mode (mirrors the ERP): INCLUSIVE prices already
    // contain tax (extract it, don't add on top), EXCLUSIVE adds it on top. Same
    // rule as the voucher calc + the app's LocalOfferEvaluator — otherwise the
    // sale screen shows tax added on top even for an inclusive-priced company.
    const settingsRow = await this.settingsRepo.findOne({ where: { id: 1 } });
    const taxInclusive = settingsRow?.taxCalcMethod === 'INCLUSIVE';

    // Clamp per-line discount to the line gross, then build the response.
    const resultLines: EvaluatedLine[] = [];
    let lineDiscountTotal = 0;
    let taxFils = 0;
    for (const [itemNumber, l] of work) {
      const gross = roundFils(l.qty * l.unitPriceFils);
      const discount = Math.min(l.discountFils, gross);
      const net = gross - discount;
      lineDiscountTotal += discount;
      taxFils += taxInclusive
        ? net - (l.taxPct > 0 ? roundFils((net * 100) / (100 + l.taxPct)) : net)
        : roundFils(net * (l.taxPct / 100));
      resultLines.push({
        itemNumber,
        qty: l.qty,
        unitPriceFils: l.unitPriceFils,
        lineDiscountFils: discount,
        lineNetFils: net,
        offers: l.offers,
      });
    }

    const netBeforeInvoiceDiscount = subtotalFils - lineDiscountTotal;
    const clampedInvoiceDiscount = Math.min(
      invoiceDiscountFils,
      netBeforeInvoiceDiscount,
    );
    // INCLUSIVE: tax is already inside the net, so the grand total is just the
    // net (tax is reported for information). EXCLUSIVE: tax is added on top.
    const grandTotalFils =
      netBeforeInvoiceDiscount +
      (taxInclusive ? 0 : taxFils) -
      clampedInvoiceDiscount;

    return {
      lines: resultLines,
      freeLines,
      invoiceDiscountFils: clampedInvoiceDiscount,
      appliedOffers,
      totals: {
        subtotalFils,
        lineDiscountFils: lineDiscountTotal,
        invoiceDiscountFils: clampedInvoiceDiscount,
        totalDiscountFils: lineDiscountTotal + clampedInvoiceDiscount,
        taxFils,
        grandTotalFils,
      },
    };
  }

  /**
   * The offers that could apply to this customer right now — schedule, targeting
   * and limits checked, the cart not (that is evaluate()'s job). No customer
   * (a store guest, or an app account VanFlow does not know) = only the offers
   * meant for everyone. The store uses it to badge products.
   */
  async liveOfferIds(customerNumber: string | null, at: Date = new Date()): Promise<string[]> {
    const offers = await this.offersRepo.find({
      where: { isActive: true },
      order: { priority: 'DESC', createdAt: 'ASC' },
    });
    const ctx: EvaluationContext = { customerNumber, at };
    const customer = customerNumber
      ? await this.customersRepo.findOne({ where: { customerNumber } })
      : null;
    const isNew =
      customer && offers.some((o) => o.eligibility?.customerScope === 'NEW_ONLY')
        ? await this.isNewCustomer(customer.customerNumber)
        : false;
    const segmentIds =
      customer && offers.some((o) => (o.eligibility?.segmentIds?.length ?? 0) > 0)
        ? new Set(
            (
              await this.segmentMembersRepo.find({
                where: { customerId: customer.id },
                select: { segmentId: true },
              })
            ).map((m) => m.segmentId),
          )
        : new Set<string>();
    const perCustomer = await this.loadPerCustomerCounts(offers, ctx);
    return offers
      .filter(
        (o) =>
          this.isWithinSchedule(o, at) &&
          this.isEligible(o.eligibility, customer, ctx, isNew, segmentIds) &&
          (o.totalRedemptionLimit == null || o.redemptionCount < o.totalRedemptionLimit) &&
          (o.perCustomerLimit == null || (perCustomer.get(o.id) ?? 0) < o.perCustomerLimit),
      )
      .map((o) => o.id);
  }

  /** Free-gift count: one per `itemsPerGift` bought, capped at `maxFreeQty`. */
  private giftFreeQty(reward: GiftReward, qty: number): number {
    if (!reward.itemsPerGift || reward.itemsPerGift < 1) return 0;
    const perStep =
      reward.giftsPerStep && reward.giftsPerStep > 0 ? reward.giftsPerStep : 1;
    const n = Math.floor(qty / reward.itemsPerGift) * perStep;
    return reward.maxFreeQty != null ? Math.min(n, reward.maxFreeQty) : n;
  }

  /**
   * The effective percent for a percentage reward given a quantity. The base
   * percent applies at the offer's threshold (`anchor` — minItemCount for a
   * payment offer, minQty for an item offer); each full `itemsPerStep` ABOVE the
   * anchor adds one multiplier step:
   *   steps = floor(max(0, count − anchor) / itemsPerStep)
   *   pct   = base × (1 + multiplier × steps)
   * So at exactly the threshold you get the base rate (not base × 2). STATIC
   * ignores the multiplier. Capped at maxPercent and never above 100.
   */
  private effectivePercent(
    reward: Pick<
      LinePercentDiscountReward,
      'basePercent' | 'mode' | 'multiplier' | 'itemsPerStep' | 'maxPercent'
    >,
    count: number,
    anchor = 0,
  ): number {
    const steps =
      reward.mode === 'DYNAMIC' && reward.itemsPerStep
        ? Math.floor(Math.max(0, count - anchor) / reward.itemsPerStep)
        : 0;
    const pct = reward.basePercent * (1 + (reward.multiplier ?? 0) * steps);
    const cap = Math.min(reward.maxPercent ?? 100, 100);
    return Math.max(0, Math.min(pct, cap));
  }

  /**
   * The effective amount (fils) PER UNIT for an amount-off reward — the fils twin
   * of {@link effectivePercent}, shared by LINE_AMOUNT_DISCOUNT (every line) and
   * ITEM_AMOUNT_DISCOUNT (selected lines). Base applies at the anchor (minItemCount or
   * minQty); each full `itemsPerStep` above it adds one multiplier step. STATIC
   * ignores the multiplier. Capped at `maxAmountFils` (no natural upper bound
   * otherwise); the per-line clamp to the line gross still prevents a negative net.
   *
   * BUNDLE pays a LUMP SUM per completed group instead of a per-unit rate: the
   * first group lands at the reward's minQty and each `itemsPerStep` above it
   * adds another, capped at `maxAmountFils` as a
   * TOTAL. It is returned divided by `count` so the caller's existing per-line
   * `perUnit × lineQty` machinery distributes the lump sum across the offer's lines
   * proportionally (and every line/gross clamp still applies). The division is left
   * fractional on purpose — rounding happens once, on each line's fils total.
   */
  private effectiveAmount(
    reward: Pick<
      LineAmountDiscountReward | ItemAmountDiscountReward,
      'baseAmountFils' | 'mode' | 'multiplier' | 'itemsPerStep' | 'maxAmountFils'
    >,
    count: number,
    anchor = 0,
  ): number {
    if (reward.mode === 'BUNDLE') {
      const per = reward.itemsPerStep && reward.itemsPerStep > 0 ? reward.itemsPerStep : 1;
      // The FIRST group completes at `anchor` (the reward's minQty), and every
      // `per` items after that adds another. Counting plain floor(count / per)
      // ignored minQty entirely, so an offer set to start at 1 with a step of 2
      // paid nothing until the 2nd unit. Falling back to `per` when there is no
      // anchor keeps the old floor(count / per) behaviour exactly.
      const firstAt = anchor >= 1 ? anchor : per;
      const groups = count < firstAt ? 0 : 1 + Math.floor((count - firstAt) / per);
      if (groups <= 0 || count <= 0) return 0;
      const total = reward.baseAmountFils * groups;
      const cap = reward.maxAmountFils ?? Number.POSITIVE_INFINITY;
      return Math.max(0, Math.min(total, cap)) / count;
    }
    const steps =
      reward.mode === 'DYNAMIC' && reward.itemsPerStep
        ? Math.floor(Math.max(0, count - anchor) / reward.itemsPerStep)
        : 0;
    const amt = reward.baseAmountFils * (1 + (reward.multiplier ?? 0) * steps);
    const cap = reward.maxAmountFils ?? Number.POSITIVE_INFINITY;
    return Math.max(0, Math.min(amt, cap));
  }

  // ---- gating ----

  /**
   * Conflict-resolution priority for the per-line "best offer wins" comparison:
   * a targeted offer (SPECIFIC/SEGMENT/NEW_ONLY) always beats a generic ALL offer
   * in the same category (payment-method vs item), regardless of discount value —
   * amount only breaks a tie WITHIN the same rank. Without this, a customer-specific
   * offer with the same or lower amount than a general one could never win, which
   * defeats the entire point of scoping an offer to a specific customer.
   */
  private scopeRank(offer: Offer): number {
    return (offer.eligibility?.customerScope ?? 'ALL') === 'ALL' ? 0 : 1;
  }

  private isWithinSchedule(offer: Offer, at: Date): boolean {
    if (offer.validFrom && at < new Date(offer.validFrom)) return false;
    if (offer.validTo && at > new Date(offer.validTo)) return false;
    if (offer.daysOfWeek?.length && !offer.daysOfWeek.includes(at.getDay())) {
      return false;
    }
    if (offer.timeFrom || offer.timeTo) {
      const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(
        at.getMinutes(),
      ).padStart(2, '0')}`;
      if (offer.timeFrom && hhmm < offer.timeFrom) return false;
      if (offer.timeTo && hhmm > offer.timeTo) return false;
    }
    return true;
  }

  private isEligible(
    eligibility: OfferEligibility | undefined,
    customer: Customer | null,
    ctx: EvaluationContext,
    isNew: boolean,
    customerSegmentIds: Set<string> = new Set(),
  ): boolean {
    const e = eligibility ?? { customerScope: 'ALL' as const };
    switch (e.customerScope) {
      case 'ALL':
        break;
      case 'SEGMENT':
        if (e.segments?.length) {
          // Legacy free-text category match.
          if (!customer || !e.segments.includes(customer.category ?? '')) {
            return false;
          }
        } else if (!e.segmentIds?.length) {
          // SEGMENT scope with NEITHER a category list nor real segment ids targets
          // nobody — unchanged from before segmentIds existed. Without this guard a
          // criteria-less SEGMENT offer would fall through and match EVERYONE.
          return false;
        }
        // When segmentIds is set, membership is enforced by the additive check below.
        break;
      case 'SPECIFIC':
        if (!customer || !e.customerNumbers?.includes(customer.customerNumber)) {
          return false;
        }
        break;
      case 'NEW_ONLY':
        if (!customer || !isNew) return false;
        break;
    }
    // Real segment membership — additive AND filter, independent of scope. The
    // customer must belong to at least one of the offer's segments (OR within the
    // list, matching how every other array filter here behaves).
    if (e.segmentIds?.length) {
      if (!customer || !e.segmentIds.some((id) => customerSegmentIds.has(id))) {
        return false;
      }
    }
    if (e.regionIds?.length) {
      if (!customer?.regionId || !e.regionIds.includes(customer.regionId)) {
        return false;
      }
    }
    if (e.repIds?.length) {
      const rep = ctx.repId ?? customer?.repId ?? null;
      if (!rep || !e.repIds.includes(rep)) return false;
    }
    if (e.storeNumbers?.length) {
      if (!ctx.storeNumber || !e.storeNumbers.includes(ctx.storeNumber)) {
        return false;
      }
    }
    return true;
  }

  /** True when the customer has no prior SALE voucher. */
  async isNewCustomer(
    customerNumber: string,
    excludeVoucherNumber?: string,
  ): Promise<boolean> {
    const qb = this.vouchersRepo
      .createQueryBuilder('v')
      .where('v.customerNumber = :c', { c: customerNumber })
      .andWhere("v.transKind = 'SALE'");
    if (excludeVoucherNumber) {
      qb.andWhere('v.voucherNumber != :ex', { ex: excludeVoucherNumber });
    }
    return (await qb.getCount()) === 0;
  }

  // ---- loaders / helpers ----

  private toCartMap(lines: CartLineInput[]): Map<string, number> {
    const cart = new Map<string, number>();
    for (const l of lines) {
      cart.set(l.itemNumber, (cart.get(l.itemNumber) ?? 0) + l.qty);
    }
    return cart;
  }

  private async loadItems(
    cart: Map<string, number>,
    offers: Offer[],
  ): Promise<Map<string, ItemInfo>> {
    const numbers = new Set<string>(cart.keys());
    // Gift pools need prices too (the free line is the item at its real price).
    for (const o of offers) {
      if (o.reward?.kind === 'GIFT') {
        for (const g of (o.reward as GiftReward).giftItems ?? []) numbers.add(g);
      }
    }
    if (!numbers.size) return new Map();
    const items = await this.itemsRepo.find({
      where: { itemNumber: In([...numbers]) },
    });
    return new Map(
      items.map((i) => [
        i.itemNumber,
        {
          priceFils: i.price ?? 0,
          taxPct: Number(i.taxPercentage ?? 0),
          name: i.nameEn || i.name,
        },
      ]),
    );
  }

  private async loadPerCustomerCounts(
    offers: Offer[],
    ctx: EvaluationContext,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (!ctx.customerNumber || !offers.some((o) => o.perCustomerLimit != null)) {
      return counts;
    }
    const rows = await this.redemptionsRepo
      .createQueryBuilder('r')
      .select('r.offerId', 'offerId')
      .addSelect('COUNT(*)', 'cnt')
      .where('r.customerNumber = :c', { c: ctx.customerNumber })
      .groupBy('r.offerId')
      .getRawMany<{ offerId: string; cnt: string }>();
    for (const row of rows) counts.set(row.offerId, Number(row.cnt));
    return counts;
  }

  private summarize(offer: Offer): string {
    if (offer.type === 'ITEM_QTY_REWARD') {
      const items = (offer.trigger as ItemSetTrigger).itemNumbers ?? [];
      const r = offer.reward;
      const on = items.join('/');
      if (r?.kind === 'GIFT') {
        const cap = r.maxFreeQty != null ? ` (max ${r.maxFreeQty})` : '';
        const per = r.giftsPerStep && r.giftsPerStep > 1 ? `${r.giftsPerStep} gifts` : '1 gift';
        return `Buy ${on}: ${per} / ${r.itemsPerGift} bought${cap}, from ${r.giftItems.length} items`;
      }
      if (r?.kind === 'ITEM_PERCENT_DISCOUNT') {
        const base =
          r.mode === 'DYNAMIC'
            ? `${r.basePercent}%→${r.maxPercent ?? r.basePercent}% dynamic`
            : `${r.basePercent}%`;
        return `Buy ${r.minQty}× ${on} → ${base} off those items`;
      }
      if (r?.kind === 'ITEM_AMOUNT_DISCOUNT') {
        const jod = (fils: number): string => (fils / 1000).toFixed(3);
        if (r.mode === 'BUNDLE') {
          return `Buy ${on} → ${jod(r.baseAmountFils)} JOD off per ${
            r.itemsPerStep ?? 1
          } bought`;
        }
        const base =
          r.mode === 'DYNAMIC'
            ? `${jod(r.baseAmountFils)}→${jod(r.maxAmountFils ?? r.baseAmountFils)} JOD dynamic`
            : `${jod(r.baseAmountFils)} JOD`;
        return `Buy ${r.minQty}× ${on} → ${base} off each unit`;
      }
      return offer.name;
    }
    const t = offer.trigger as PaymentMethodTrigger;
    const r = offer.reward;
    const labels: Record<OfferPaymentType, string> = { CASH: 'Cash', CARD: 'Visa', CREDIT: 'Credit' };
    const cond = (offerPaymentTypes(t) ?? ['CASH']).map((x) => labels[x]).join('/');
    const jod = (fils: number): string => (fils / 1000).toFixed(3);
    const mins: string[] = [];
    if (t.minOrderTotal) mins.push(`≥ ${(t.minOrderTotal / 1000).toFixed(3)} JOD`);
    // Quantity band: show the interval when a ceiling is set, else the floor only.
    if (t.minItemCount != null && t.maxItemCount != null) {
      mins.push(`${t.minItemCount}–${t.maxItemCount} items`);
    } else if (t.maxItemCount != null) {
      mins.push(`≤ ${t.maxItemCount} items`);
    } else if (t.minItemCount) {
      mins.push(`≥ ${t.minItemCount} items`);
    }
    const suffix = mins.length ? ` (${mins.join(', ')})` : '';
    if (r?.kind === 'TABLE_AMOUNT_DISCOUNT') {
      const n = r.entries?.length ?? 0;
      return `${cond} · per-item amount off (${n} item${n === 1 ? '' : 's'})${suffix}`;
    }
    if (r?.kind === 'TABLE_PERCENT_DISCOUNT') {
      const n = r.entries?.length ?? 0;
      return `${cond} · per-item % off (${n} item${n === 1 ? '' : 's'})${suffix}`;
    }
    if (r?.kind === 'LINE_AMOUNT_DISCOUNT') {
      if (r.mode === 'DYNAMIC') {
        const cap = r.maxAmountFils != null ? ` up to ${jod(r.maxAmountFils)} JOD` : '';
        return `${cond} · ${jod(r.baseAmountFils)} JOD per unit, ×${r.multiplier ?? 0} per ${
          r.itemsPerStep ?? '?'
        } items${cap}${suffix}`;
      }
      return `${cond} · ${jod(r.baseAmountFils)} JOD off each unit${suffix}`;
    }
    const rp = r as LinePercentDiscountReward;
    if (rp?.mode === 'DYNAMIC') {
      const cap = rp.maxPercent != null ? ` up to ${rp.maxPercent}%` : '';
      return `${cond} · ${rp.basePercent}% per line, ×${rp.multiplier ?? 0} per ${
        rp.itemsPerStep ?? '?'
      } items${cap}${suffix}`;
    }
    return `${cond} · ${rp?.basePercent ?? 0}% off each line${suffix}`;
  }
}
