/**
 * Pure shaping between VanFlow's offers and the store app (docs/SPEC-store-app.md §13).
 * No database here, so the rules are tested alone.
 *
 * VanFlow stays the offers engine: the store lists these offers, the store's admin
 * switches each one on or off for the app, and every cart is priced by
 * POST integration/store/offers/evaluate. App orders always pay cash.
 */
import type {
  GiftReward,
  ItemAmountDiscountReward,
  ItemPercentDiscountReward,
  ItemSetTrigger,
  LineAmountDiscountReward,
  LinePercentDiscountReward,
  OfferEligibility,
  PaymentMethodTrigger,
  TableAmountDiscountReward,
  TablePercentDiscountReward,
} from '../offers/offers.types';
import { offerCoversPayment, offerPaymentTypes, type OfferPaymentType } from '../offers/offers.types';

/** The fields of an offer the shaping reads. */
export interface OfferLike {
  id: string;
  name: string;
  description?: string | null;
  type: string;
  trigger: unknown;
  reward: unknown;
  eligibility?: OfferEligibility | null;
  validFrom?: Date | null;
  validTo?: Date | null;
  daysOfWeek?: number[] | null;
  timeFrom?: string | null;
  timeTo?: string | null;
  isActive: boolean;
  updatedAt?: Date | null;
}

/** Who the offer is for, as the store needs to know it. */
export type StoreOfferAudience = 'ALL' | 'TARGETED';

/** One VanFlow offer as the store keeps it. */
export interface StoreOffer {
  id: string;
  name: string;
  description: string | null;
  /** PAYMENT_METHOD_DISCOUNT | ITEM_QTY_REWARD */
  type: string;
  /** The reward kind: GIFT, ITEM_PERCENT_DISCOUNT, LINE_PERCENT_DISCOUNT … */
  rewardKind: string | null;
  /** One Arabic sentence the customer can read, e.g. "اشترِ 10 من … واحصل على 1 مجاناً". */
  summaryAr: string;
  /** Switched on in VanFlow. */
  active: boolean;
  /** Payment types the offer asks for; null = any. */
  paymentTypes: OfferPaymentType[] | null;
  /** App orders pay cash: false = this offer can never apply in the app (credit-only, Visa-only…). */
  appliesToApp: boolean;
  /** ALL = everyone (guests too); TARGETED = some customers, segments, regions or reps only. */
  audience: StoreOfferAudience;
  /** The items that trigger it (empty = every item, a payment-method offer). Item number = the base SKU code. */
  itemNumbers: string[];
  /** Gift choices (GIFT only). */
  giftItemNumbers: string[];
  /** Quantity of the trigger items from which it starts (1 when not set). */
  minQty: number | null;
  validFrom: string | null;
  validTo: string | null;
  daysOfWeek: number[] | null;
  timeFrom: string | null;
  timeTo: string | null;
  updatedAt: string | null;
}

const round3 = (n: number): number => Math.round((Number(n) || 0) * 1000) / 1000;
const jod = (fils: number): string => `${round3(fils / 1000)} د.أ`;
const pct = (n: number): string => `${round3(n)}%`;

/** "صنف أ" / "صنف أ وصنف ب" / "صنف أ، صنف ب و3 أصناف أخرى" */
export function itemsPhraseAr(numbers: string[], nameOf: (itemNumber: string) => string): string {
  const names = numbers.map((n) => nameOf(n) || n);
  if (!names.length) return 'الأصناف المشمولة';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} و${names[1]}`;
  if (names.length === 3) return `${names[0]}، ${names[1]} و${names[2]}`;
  return `${names[0]}، ${names[1]} و${names.length - 2} أصناف أخرى`;
}

const PAY_AR: Record<OfferPaymentType, string> = { CASH: 'كاش', CARD: 'فيزا', CREDIT: 'ذمم' };

/** The offer in one Arabic sentence the customer can read. */
export function summarizeOfferAr(o: OfferLike, nameOf: (itemNumber: string) => string): string {
  if (o.type === 'ITEM_QTY_REWARD') {
    const items = itemsPhraseAr((o.trigger as ItemSetTrigger)?.itemNumbers ?? [], nameOf);
    const r = o.reward as { kind?: string };
    if (r?.kind === 'GIFT') {
      const g = r as GiftReward;
      const per = g.giftsPerStep && g.giftsPerStep > 1 ? `${g.giftsPerStep} هدايا` : 'هدية';
      const pool = g.giftItems?.length ? ` من: ${itemsPhraseAr(g.giftItems, nameOf)}` : '';
      const cap = g.maxFreeQty != null ? ` (حتى ${g.maxFreeQty})` : '';
      return `اشترِ ${g.itemsPerGift} من ${items} واحصل على ${per} مجاناً${pool}${cap}`;
    }
    if (r?.kind === 'ITEM_PERCENT_DISCOUNT') {
      const p = r as ItemPercentDiscountReward;
      const rate =
        p.mode === 'DYNAMIC' && p.maxPercent != null && p.maxPercent > p.basePercent
          ? `خصم يبدأ من ${pct(p.basePercent)} ويصل إلى ${pct(p.maxPercent)}`
          : `خصم ${pct(p.basePercent)}`;
      return `اشترِ ${p.minQty || 1} أو أكثر من ${items} وخذ ${rate}`;
    }
    if (r?.kind === 'ITEM_AMOUNT_DISCOUNT') {
      const a = r as ItemAmountDiscountReward;
      if (a.mode === 'BUNDLE') {
        return `خصم ${jod(a.baseAmountFils)} على كل ${a.itemsPerStep ?? 1} من ${items}`;
      }
      return `اشترِ ${a.minQty || 1} أو أكثر من ${items} وخذ خصم ${jod(a.baseAmountFils)} على كل حبة`;
    }
    return o.name;
  }
  // PAYMENT_METHOD_DISCOUNT
  const t = (o.trigger ?? {}) as PaymentMethodTrigger;
  const r = o.reward as { kind?: string };
  let what: string;
  if (r?.kind === 'TABLE_PERCENT_DISCOUNT' || r?.kind === 'TABLE_AMOUNT_DISCOUNT') {
    const entries = (r as TablePercentDiscountReward | TableAmountDiscountReward).entries ?? [];
    what = `خصومات على ${itemsPhraseAr(entries.map((e) => e.itemNumber), nameOf)}`;
  } else if (r?.kind === 'LINE_AMOUNT_DISCOUNT') {
    what = `خصم ${jod((r as LineAmountDiscountReward).baseAmountFils)} على كل حبة`;
  } else {
    const p = r as LinePercentDiscountReward;
    what =
      p?.mode === 'DYNAMIC' && p.maxPercent != null && p.maxPercent > p.basePercent
        ? `خصم يبدأ من ${pct(p.basePercent)} ويصل إلى ${pct(p.maxPercent)} على كل الأصناف`
        : `خصم ${pct(p?.basePercent ?? 0)} على كل الأصناف`;
  }
  const conds: string[] = [];
  const pays = offerPaymentTypes(t);
  if (pays?.length) conds.push(`عند الدفع ${pays.map((x) => PAY_AR[x]).join(' أو ')}`);
  if (t.minOrderTotal) conds.push(`للطلبات من ${jod(t.minOrderTotal)}`);
  if (t.minItemCount != null && t.maxItemCount != null) conds.push(`من ${t.minItemCount} إلى ${t.maxItemCount} حبة`);
  else if (t.minItemCount) conds.push(`من ${t.minItemCount} حبة وأكثر`);
  else if (t.maxItemCount != null) conds.push(`حتى ${t.maxItemCount} حبة`);
  return conds.length ? `${what} ${conds.join('، ')}` : what;
}

/** Everyone, or only some customers? Any targeting filter makes it TARGETED. */
export function audienceOf(e: OfferEligibility | null | undefined): StoreOfferAudience {
  if (!e) return 'ALL';
  const filtered =
    (e.segmentIds?.length ?? 0) > 0 ||
    (e.regionIds?.length ?? 0) > 0 ||
    (e.repIds?.length ?? 0) > 0 ||
    (e.storeNumbers?.length ?? 0) > 0;
  return (e.customerScope ?? 'ALL') === 'ALL' && !filtered ? 'ALL' : 'TARGETED';
}

/** An offer in the store's terms. */
export function toStoreOffer(o: OfferLike, nameOf: (itemNumber: string) => string): StoreOffer {
  const reward = (o.reward ?? {}) as { kind?: string; minQty?: number; giftItems?: string[]; itemsPerGift?: number };
  const trigger = (o.trigger ?? {}) as { itemNumbers?: string[]; paymentTypes?: string[] | null; paymentCondition?: string | null };
  const paymentTypes = offerPaymentTypes(trigger);
  // A payment-method offer must name its types (none = applies to nothing); an item offer with none = any.
  const appliesToApp =
    o.type === 'PAYMENT_METHOD_DISCOUNT' ? paymentTypes != null && paymentTypes.includes('CASH') : offerCoversPayment(paymentTypes, 'CASH');
  const minQty =
    o.type === 'ITEM_QTY_REWARD'
      ? reward.kind === 'GIFT'
        ? (reward.itemsPerGift ?? null)
        : Number(reward.minQty) > 0
          ? Number(reward.minQty)
          : 1
      : null;
  return {
    id: o.id,
    name: o.name,
    description: o.description ?? null,
    type: o.type,
    rewardKind: reward.kind ?? null,
    summaryAr: summarizeOfferAr(o, nameOf),
    active: o.isActive,
    paymentTypes,
    appliesToApp,
    audience: audienceOf(o.eligibility),
    itemNumbers: o.type === 'ITEM_QTY_REWARD' ? [...(trigger.itemNumbers ?? [])] : [],
    giftItemNumbers: reward.kind === 'GIFT' ? [...(reward.giftItems ?? [])] : [],
    minQty,
    validFrom: o.validFrom ? new Date(o.validFrom).toISOString() : null,
    validTo: o.validTo ? new Date(o.validTo).toISOString() : null,
    daysOfWeek: o.daysOfWeek?.length ? [...o.daysOfWeek] : null,
    timeFrom: o.timeFrom ?? null,
    timeTo: o.timeTo ?? null,
    updatedAt: o.updatedAt ? new Date(o.updatedAt).toISOString() : null,
  };
}

// ── Pricing a store cart ────────────────────────────────────────────────────

/** One store cart line, resolved to its VanFlow item. */
export interface StoreCartLine {
  /** The store's key for the line (echoed back). */
  key: string;
  itemNumber: string;
  /** Base units in one of the line's units (1 for the base SKU, 24 for a carton of 24). */
  unitBaseQty: number;
  /** In the line's own unit. */
  quantity: number;
  /** What the customer pays for one of the line's unit, JOD. */
  unitPrice: number;
}

/**
 * The engine works per item in base units. Merge the store's lines into that: the
 * base quantity per item, and one base unit's price (the lines' weighted average,
 * in fils) so percent offers discount the store's own price.
 */
export function engineCart(lines: StoreCartLine[]): {
  lines: Array<{ itemNumber: string; qty: number }>;
  unitPriceFilsByItem: Record<string, number>;
} {
  const qty = new Map<string, number>();
  const gross = new Map<string, number>();
  for (const l of lines) {
    const base = Math.max(0, Number(l.quantity) || 0) * (l.unitBaseQty > 0 ? l.unitBaseQty : 1);
    if (base <= 0) continue;
    qty.set(l.itemNumber, (qty.get(l.itemNumber) ?? 0) + base);
    gross.set(l.itemNumber, (gross.get(l.itemNumber) ?? 0) + Math.max(0, Number(l.quantity)) * Math.max(0, Number(l.unitPrice)) * 1000);
  }
  const unitPriceFilsByItem: Record<string, number> = {};
  for (const [item, q] of qty) unitPriceFilsByItem[item] = (gross.get(item) ?? 0) / q;
  return { lines: [...qty].map(([itemNumber, q]) => ({ itemNumber, qty: q })), unitPriceFilsByItem };
}

/**
 * Hand an item's discount (fils) back to the store lines of that item, in
 * proportion to each line's value; the last line takes the rounding rest so the
 * parts add up to the whole. JOD, 3 decimals.
 */
export function splitItemDiscount(lines: StoreCartLine[], itemNumber: string, discountFils: number): Map<string, number> {
  const out = new Map<string, number>();
  const mine = lines.filter((l) => l.itemNumber === itemNumber && Number(l.quantity) > 0);
  const total = Math.max(0, Math.round(discountFils));
  if (!mine.length || total <= 0) return out;
  const values = mine.map((l) => Number(l.quantity) * Number(l.unitPrice));
  const sum = values.reduce((s, v) => s + v, 0);
  let left = total;
  mine.forEach((l, i) => {
    const part = i === mine.length - 1 ? left : sum > 0 ? Math.round((total * values[i]) / sum) : Math.floor(total / mine.length);
    const fils = Math.min(Math.max(0, part), left);
    left -= fils;
    out.set(l.key, round3(fils / 1000));
  });
  return out;
}
