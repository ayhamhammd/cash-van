/**
 * Offers engine — shared type model.
 *
 * Offer types are a closed vocabulary. We start with a single type — a
 * PAYMENT-METHOD per-line percentage discount — and add more over time. Each
 * type's trigger/reward shapes live in the `trigger`/`reward` jsonb columns; the
 * legality per `type` is enforced in OffersService.validateConfig().
 *
 * Money: all amounts in this module are INTEGER fils (1 JOD = 1000 fils), the
 * project's canonical unit (see src/common/utils/currency.util.ts). Item discounts
 * come in two flavours: PERCENT (0–100) and a fixed AMOUNT-off per unit (fils).
 */

export type OfferType = 'PAYMENT_METHOD_DISCOUNT' | 'ITEM_QTY_REWARD';

export const OFFER_TYPES: OfferType[] = [
  'PAYMENT_METHOD_DISCOUNT',
  'ITEM_QTY_REWARD',
];

/** Payment types as they arrive on a voucher (payments[].paymentType). */
export type PaymentType = 'CASH' | 'CHEQUE' | 'TRANSFER' | 'CARD' | 'CREDIT';
export const PAYMENT_TYPES: PaymentType[] = [
  'CASH',
  'CHEQUE',
  'TRANSFER',
  'CARD',
  'CREDIT',
];

/**
 * LEGACY: the single condition offers carried before Visa. Still read (and still
 * written, derived from [paymentTypes]) so phone builds that predate
 * `paymentTypes` keep evaluating; never used to decide anything on the server.
 */
export type PaymentCondition = 'CASH' | 'CREDIT';
export const PAYMENT_CONDITIONS: PaymentCondition[] = ['CASH', 'CREDIT'];

/**
 * The payment types an offer can be limited to (todo-tasks/07, FlowVan).
 *
 * An offer applies to a sale only when the sale's [paymentTypeOf] is in its list.
 * Visa is its own type: a cash offer no longer discounts a Visa sale — the old
 * single `paymentCondition: 'CASH'` meant "anything not credit", so every cash
 * offer silently applied to Visa too.
 */
export type OfferPaymentType = 'CASH' | 'CARD' | 'CREDIT';
export const OFFER_PAYMENT_TYPES: OfferPaymentType[] = ['CASH', 'CARD', 'CREDIT'];

/**
 * How a sale pays, for offers and reports — ONE rule, the same on the phone
 * (LocalOfferEvaluator.paymentTypeOf):
 *  - CREDIT if any payment line is on account (the defining fact of the sale),
 *  - else CARD if any line is Visa,
 *  - else CASH (cash, cheque, transfer — and no line at all).
 */
export function paymentTypeOf(methods: Array<string | null | undefined>): OfferPaymentType {
  if (methods.some((m) => m === 'CREDIT')) return 'CREDIT';
  if (methods.some((m) => m === 'CARD')) return 'CARD';
  return 'CASH';
}

/**
 * The payment types an offer covers, or null for "every payment type".
 *
 * Reads `paymentTypes` when present; otherwise the legacy `paymentCondition`,
 * where CASH now means cash ONLY — not Visa. That reading is the fix: an offer
 * written as "cash" before Visa existed never meant to discount a card sale.
 */
export function offerPaymentTypes(
  t: { paymentTypes?: readonly string[] | null; paymentCondition?: string | null } | null | undefined,
): OfferPaymentType[] | null {
  const listed = (t?.paymentTypes ?? []).filter((x): x is OfferPaymentType =>
    (OFFER_PAYMENT_TYPES as readonly string[]).includes(x),
  );
  if (listed.length) return OFFER_PAYMENT_TYPES.filter((x) => listed.includes(x));
  if (t?.paymentCondition === 'CREDIT') return ['CREDIT'];
  if (t?.paymentCondition === 'CASH') return ['CASH'];
  return null;
}

/** Does an offer limited to [covered] (null = all) apply to a sale paid by [payType]? */
export function offerCoversPayment(
  covered: OfferPaymentType[] | null,
  payType: OfferPaymentType,
): boolean {
  return covered == null || covered.includes(payType);
}

/**
 * The legacy single condition derived from a payment-type list, for phone builds
 * that only read `paymentCondition`: CREDIT for a credit-only offer, CASH otherwise.
 * Lossy on purpose — those builds cannot express Visa — and gone once the fleet
 * has updated.
 */
export function legacyPaymentCondition(
  types: OfferPaymentType[] | null,
): PaymentCondition | undefined {
  if (!types) return undefined;
  return types.length === 1 && types[0] === 'CREDIT' ? 'CREDIT' : 'CASH';
}

/**
 * How an amount/percent reward scales with quantity:
 * - `STATIC`  — flat rate, never scales.
 * - `DYNAMIC` — the PER-UNIT rate steps up every `itemsPerStep` units above the
 *   threshold, so the line total grows with every extra unit.
 * - `BUNDLE`  — a LUMP SUM per completed group of `itemsPerStep` units: the line
 *   total is `base × floor(qty / itemsPerStep)` and only changes when a new group
 *   completes (qty 2→1×, 3→1×, 4→2×, 5→2×). Amount rewards only; percent rewards
 *   treat it as STATIC.
 */
export type DiscountMode = 'STATIC' | 'DYNAMIC' | 'BUNDLE';
export const DISCOUNT_MODES: DiscountMode[] = ['STATIC', 'DYNAMIC', 'BUNDLE'];

export type RewardKind =
  | 'LINE_PERCENT_DISCOUNT'
  | 'LINE_AMOUNT_DISCOUNT'
  | 'TABLE_AMOUNT_DISCOUNT'
  | 'TABLE_PERCENT_DISCOUNT'
  | 'GIFT'
  | 'ITEM_PERCENT_DISCOUNT'
  | 'ITEM_AMOUNT_DISCOUNT';
export type CustomerScope = 'ALL' | 'SEGMENT' | 'SPECIFIC' | 'NEW_ONLY';

// ---- trigger configs ----

export interface PaymentMethodTrigger {
  /** The payment types this discount applies to — at least one. See [offerPaymentTypes]. */
  paymentTypes?: OfferPaymentType[];
  /** LEGACY, derived from [paymentTypes] for old phone builds. Never read by the engine directly. */
  paymentCondition?: PaymentCondition;
  /** Minimum order subtotal (fils) for the offer to apply. */
  minOrderTotal?: number;
  /** Minimum total item count (sum of qty) for the offer to apply — band floor. */
  minItemCount?: number;
  /**
   * Maximum total item count (sum of qty) for the offer to apply — band ceiling.
   * Together with `minItemCount` this forms an INCLUSIVE quantity band, e.g.
   * [1, 49] then [50, 99]. Null/undefined = no ceiling (open-ended, legacy
   * behaviour). Admins create one offer per band; the order's total unit count
   * selects which offer applies.
   */
  maxItemCount?: number;
}

/** ITEM_QTY_REWARD: the offer's selected items. The trigger quantity is the
 *  COMBINED qty of these items in the cart. */
export interface ItemSetTrigger {
  itemNumbers: string[];
  /**
   * Optional payment gate: when set, the ITEM_QTY_REWARD only applies to sales paid
   * by one of these types. Absent = every payment type, Visa included.
   */
  paymentTypes?: OfferPaymentType[];
  /** LEGACY, derived from [paymentTypes] for old phone builds. */
  paymentCondition?: PaymentCondition;
}

export type OfferTriggerConfig =
  | PaymentMethodTrigger
  | ItemSetTrigger
  | Record<string, never>;

// ---- reward configs ----

/** A free item granted by an offer (kept for the redemption ledger shape). */
export interface FreeItemSpec {
  itemNumber: string;
  qty: number;
}

/**
 * A percentage discount applied to EVERY line of the order. STATIC keeps the
 * percent fixed; DYNAMIC scales it up with the order's item count:
 *   effectivePct = basePercent × (1 + multiplier × floor(itemCount / itemsPerStep))
 * capped at maxPercent (and never above 100).
 */
export interface LinePercentDiscountReward {
  kind: 'LINE_PERCENT_DISCOUNT';
  /** Base percentage, 0–100. */
  basePercent: number;
  mode: DiscountMode;
  /** DYNAMIC only: fraction of base added per step, e.g. 0.5. */
  multiplier?: number;
  /** DYNAMIC only: items per multiplication step, e.g. 6. */
  itemsPerStep?: number;
  /** DYNAMIC only: cap on the effective percent, 0–100. */
  maxPercent?: number;
}

/**
 * A fixed amount (fils) off EACH UNIT, on every line of the order — the amount-off
 * twin of LinePercentDiscountReward, for a PAYMENT_METHOD_DISCOUNT. Each qualifying
 * line gets `baseAmountFils × line qty` off (so 10 units × 50 fils = 500 fils),
 * clamped to the line gross. STATIC keeps the per-unit amount fixed; DYNAMIC scales
 * it with the order's item count the same way the percent reward does:
 *   effectiveAmount = baseAmountFils × (1 + multiplier × floor((count − anchor) / itemsPerStep))
 * capped at `maxAmountFils`. (Per-unit like ITEM_AMOUNT_DISCOUNT, but applied to
 * every line rather than only the selected items.)
 */
export interface LineAmountDiscountReward {
  kind: 'LINE_AMOUNT_DISCOUNT';
  /** Amount off each unit, in fils. */
  baseAmountFils: number;
  mode: DiscountMode;
  /** DYNAMIC only: fraction of base added per step, e.g. 0.5. */
  multiplier?: number;
  /** DYNAMIC only: items per multiplication step, e.g. 6. */
  itemsPerStep?: number;
  /** DYNAMIC only: cap on the per-unit amount, in fils (absolute cap). */
  maxAmountFils?: number;
  /**
   * Optional cap on the per-unit amount as a % of the LINE's unit price (0–100),
   * applied per line (so it adapts to each item's price). Combined with
   * `maxAmountFils` when both are set — the tighter cap wins.
   */
  maxPercentOfPrice?: number;
}

/**
 * One row of a per-item discount table (PAYMENT_METHOD_DISCOUNT, "dynamic" mode).
 * Exactly one of `percent` / `amountFils` is meaningful, matching the reward kind
 * (`TABLE_PERCENT_DISCOUNT` → percent; `TABLE_AMOUNT_DISCOUNT` → amountFils).
 */
export interface TableEntry {
  itemNumber: string;
  /** TABLE_PERCENT_DISCOUNT: % off this item's line, 0–100. */
  percent?: number;
  /** TABLE_AMOUNT_DISCOUNT: fils off each unit of this item. */
  amountFils?: number;
  /** TABLE_AMOUNT_DISCOUNT only: cap the per-unit amount to % of unit price (0–100). */
  maxPercentOfPrice?: number;
}

/**
 * PAYMENT_METHOD_DISCOUNT "per-item table" (the user's "dynamic" offer): within a
 * quantity band, each LISTED item gets its own fixed amount (fils) off per unit.
 * Items NOT listed get NO discount from this offer. Applied per line as
 * `amountFils × line qty`, optionally capped by `maxPercentOfPrice`, clamped to
 * the line gross — same math as LINE_AMOUNT_DISCOUNT but with a per-item value.
 */
export interface TableAmountDiscountReward {
  kind: 'TABLE_AMOUNT_DISCOUNT';
  entries: TableEntry[];
}

/**
 * PAYMENT_METHOD_DISCOUNT "per-item table", percentage twin of
 * TableAmountDiscountReward: each LISTED item gets its own % off its line; items
 * not listed get nothing.
 */
export interface TablePercentDiscountReward {
  kind: 'TABLE_PERCENT_DISCOUNT';
  entries: TableEntry[];
}

/**
 * ITEM_QTY_REWARD gift: the system computes the number of free gifts from the
 * combined selected-item qty — one free gift per `itemsPerGift` bought
 * (`freeQty = floor(qty / itemsPerGift)`), capped at `maxFreeQty`. The rep picks
 * that many items from the `giftItems` pool at sale; each is added at 100% off
 * (net 0). E.g. itemsPerGift = 10 → buy 10 → 1, buy 20 → 2, buy 1000 → 100.
 */
export interface GiftReward {
  kind: 'GIFT';
  /** Pool of item numbers the rep may choose the free gift(s) from. */
  giftItems: string[];
  /** Buy this many of the selected items to earn one step of free gifts. */
  itemsPerGift: number;
  /** Free gifts granted per step (default 1). E.g. itemsPerGift 10 +
   *  giftsPerStep 3 → buy 10 → 3 free, buy 20 → 6 free. */
  giftsPerStep?: number;
  /** Optional cap on the number of free gifts. */
  maxFreeQty?: number;
}

/**
 * ITEM_QTY_REWARD discount: once the combined selected-item qty reaches `minQty`,
 * a percentage comes off each SELECTED item's line. STATIC = flat basePercent;
 * DYNAMIC = basePercent × (1 + multiplier × floor(qty / itemsPerStep)) capped.
 */
export interface ItemPercentDiscountReward {
  kind: 'ITEM_PERCENT_DISCOUNT';
  /** Threshold on the combined selected-item qty. */
  minQty: number;
  basePercent: number;
  mode: DiscountMode;
  multiplier?: number;
  itemsPerStep?: number;
  maxPercent?: number;
}

/**
 * ITEM_QTY_REWARD discount: once the combined selected-item qty reaches `minQty`,
 * a fixed amount (fils) comes off the selected items — the amount-off twin of
 * ItemPercentDiscountReward. STATIC = flat baseAmountFils per unit;
 * DYNAMIC = baseAmountFils × (1 + multiplier × floor((qty − minQty) / itemsPerStep))
 * per unit, capped at `maxAmountFils`; BUNDLE = a LUMP SUM of
 * baseAmountFils × floor(qty / itemsPerStep) for the whole selected set (see
 * {@link DiscountMode}), capped at `maxAmountFils` as a TOTAL. The per-line discount
 * is clamped to the line gross so it can never drive the line below zero.
 */
export interface ItemAmountDiscountReward {
  kind: 'ITEM_AMOUNT_DISCOUNT';
  /** Threshold on the combined selected-item qty. */
  minQty: number;
  /** STATIC/DYNAMIC: amount off per unit, in fils. BUNDLE: amount per completed group. */
  baseAmountFils: number;
  mode: DiscountMode;
  /** DYNAMIC only: fraction of base added per step, e.g. 0.5. */
  multiplier?: number;
  /** DYNAMIC: units per multiplication step. BUNDLE: units per paid group, e.g. 2. */
  itemsPerStep?: number;
  /** DYNAMIC: cap on the per-unit amount (fils). BUNDLE: cap on the TOTAL (fils). */
  maxAmountFils?: number;
  /**
   * Optional cap on the per-unit amount as a % of the item's unit price (0–100),
   * applied per line. Combined with `maxAmountFils` when both are set — tighter wins.
   */
  maxPercentOfPrice?: number;
}

export type OfferRewardConfig =
  | LinePercentDiscountReward
  | LineAmountDiscountReward
  | TableAmountDiscountReward
  | TablePercentDiscountReward
  | GiftReward
  | ItemPercentDiscountReward
  | ItemAmountDiscountReward;

// ---- eligibility / targeting ----

export interface OfferEligibility {
  customerScope: CustomerScope;
  /** SEGMENT (legacy): matches the free-text customer.category. Kept for old offers. */
  segments?: string[];
  /**
   * Real customer_segments membership: the customer must belong to at least one
   * of these segment ids. Additive AND filter, honoured under ANY customerScope.
   */
  segmentIds?: string[];
  /** SPECIFIC: explicit customer numbers. */
  customerNumbers?: string[];
  regionIds?: string[];
  repIds?: string[];
  storeNumbers?: string[];
  /**
   * Server-computed for the offline device only: the member customer numbers of
   * `segmentIds`, resolved at /offers/active time so the app can match segment
   * targeting offline without a membership table. Never set by a client.
   */
  segmentCustomerNumbers?: string[];
}

// ---- evaluation I/O (the /offers/evaluate contract) ----

export interface CartLineInput {
  itemNumber: string;
  qty: number;
}

export interface EvaluationContext {
  customerNumber?: string | null;
  repId?: string | null;
  storeNumber?: string | null;
  /** The order's payment method — drives PAYMENT_METHOD_DISCOUNT matching. */
  paymentMethod?: PaymentType | null;
  /** Gift items the rep chose (ITEM_QTY_REWARD gifts) — resolved to free lines. */
  chosenFreeItems?: string[] | null;
  /** Evaluation instant; defaults to now. */
  at?: Date;
  /**
   * Store app only: consider just these offers (the ones the store switched on).
   * Absent = every active offer, as for the salesmen.
   */
  onlyOfferIds?: string[] | null;
  /**
   * Store app only: the price of ONE base unit per item, in fils, as the store
   * sells it (its own prices, special prices and markup included). Percent offers
   * then discount what the customer pays, not VanFlow's list price.
   */
  unitPriceFilsByItem?: Record<string, number> | null;
}

/** One offer's contribution to a single line — drives the per-line offer label. */
export interface LineOfferRef {
  offerId: string;
  name: string;
  /** The percentage this offer applied to the line (0–100). */
  pct: number;
  /** Discount this offer contributed to the line (fils). */
  discountFils: number;
}

export interface EvaluatedLine {
  itemNumber: string;
  qty: number;
  unitPriceFils: number;
  /** Discount applied to this line by all offers (fils). */
  lineDiscountFils: number;
  /** qty·unitPrice − lineDiscount (pre-tax, fils). */
  lineNetFils: number;
  /** The offer(s) that discounted this line, each with its % and fils share. */
  offers: LineOfferRef[];
}

export interface FreeLine {
  itemNumber: string;
  qty: number;
  unitPriceFils: number;
  /** The offer id that granted this free line. */
  offerId: string;
}

export interface AppliedOffer {
  offerId: string;
  name: string;
  type: OfferType;
  /** Human-readable one-liner, e.g. "Cash · 5% off each line". */
  summary: string;
  /** Total discount this offer granted across lines + invoice (fils). */
  discountFils: number;
  freeItems: FreeItemSpec[];
  /** Reserved for future free-item-choice types. */
  freeItemChoice?: { choices: string[]; qty: number };
}

export interface EvaluationResult {
  lines: EvaluatedLine[];
  freeLines: FreeLine[];
  /** Invoice-level discount (unused by current types; kept for the contract). */
  invoiceDiscountFils: number;
  appliedOffers: AppliedOffer[];
  totals: {
    subtotalFils: number;
    lineDiscountFils: number;
    invoiceDiscountFils: number;
    totalDiscountFils: number;
    taxFils: number;
    grandTotalFils: number;
  };
}
