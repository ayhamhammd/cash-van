/**
 * Pure shaping between a store-app order and VanFlow's ORDER voucher
 * (docs/SPEC-store-app.md). No database here, so the rules are tested alone.
 */

/** One line as the store sends it: an ERP SKU, the quantity in that SKU's unit, and the price the customer saw. */
export interface StoreOrderLineIn {
  erpSkuId: string;
  skuCode: string;
  name: string;
  /** In the SKU's own unit (a box SKU → boxes). */
  quantity: number;
  /** ERP list price of one unit, JOD major. */
  unitPrice: number;
  /** The whole line's discount (store offers), JOD major. */
  discount?: number;
}

/** Where a SKU lives in VanFlow: the item, and for a non-base SKU the item's unit row. */
export interface ResolvedSku {
  itemNumber: string;
  itemName: string;
  itemUnitId?: string | null;
  unitCode?: string | null;
  unitName?: string | null;
  unitBaseQty?: number | null;
}

export interface StoreVoucherLine {
  itemNumber: string;
  itemName: string;
  itemQty: string;
  unitPrice: string;
  discountValue: string;
  itemUnitId?: string;
  unitCode?: string;
  unitName?: string;
  unitBaseQty?: number;
}

const money = (n: number): string => (Math.round((Number(n) || 0) * 1000) / 1000).toFixed(3);

/** A store line as a VanFlow voucher line: same unit, same price, the store's discount kept as the line discount. */
export function toVoucherLine(line: StoreOrderLineIn, sku: ResolvedSku): StoreVoucherLine {
  const out: StoreVoucherLine = {
    itemNumber: sku.itemNumber,
    itemName: sku.itemName || line.name,
    itemQty: (Math.round((Number(line.quantity) || 0) * 1000) / 1000).toFixed(3),
    unitPrice: money(line.unitPrice),
    discountValue: money(Math.max(0, line.discount ?? 0)),
  };
  if (sku.itemUnitId) {
    out.itemUnitId = sku.itemUnitId;
    if (sku.unitCode) out.unitCode = sku.unitCode;
    if (sku.unitName) out.unitName = sku.unitName;
    if (sku.unitBaseQty && sku.unitBaseQty > 0) out.unitBaseQty = sku.unitBaseQty;
  }
  return out;
}

/**
 * Where a store order stands, from VanFlow's side.
 *
 *   RECEIVED  — a draft ORDER waits for the salesman or the office to confirm it
 *   CONFIRMED — posted: the salesman will deliver it (stock reserved on his van)
 *   DELIVERED — fulfilled: turned into a sale, or invoiced in the ERP
 *   CANCELLED — cancelled here or by the customer, or its draft was deleted
 */
export type StoreOrderStatus = 'RECEIVED' | 'CONFIRMED' | 'DELIVERED' | 'CANCELLED';

export const STORE_ORDER_STATUSES: StoreOrderStatus[] = ['RECEIVED', 'CONFIRMED', 'DELIVERED', 'CANCELLED'];

export function storeOrderStatus(o: {
  cancelledAt?: Date | string | null;
  /** A SALE delivered it — also when it was sold from the cart before anyone confirmed it (§8). */
  saleVoucherNumber?: string | null;
  voucher?: { isPosted: boolean; isFulfilled: boolean; deletedAt?: Date | string | null } | null;
}): StoreOrderStatus {
  if (o.cancelledAt) return 'CANCELLED';
  if (o.saleVoucherNumber) return 'DELIVERED';
  const v = o.voucher;
  // No voucher (or a deleted draft): the office threw the order away.
  if (!v || v.deletedAt) return 'CANCELLED';
  if (v.isFulfilled) return 'DELIVERED';
  if (v.isPosted) return 'CONFIRMED';
  return 'RECEIVED';
}

/** The same rule in SQL, for filtering and counting lists. `so` = store_orders, `vh` = voucher_headers (LEFT JOIN). */
export const STORE_ORDER_STATUS_SQL = `CASE
  WHEN so.cancelled_at IS NOT NULL THEN 'CANCELLED'
  WHEN so.sale_voucher_number IS NOT NULL THEN 'DELIVERED'
  WHEN vh.id IS NULL OR vh.deleted_at IS NOT NULL THEN 'CANCELLED'
  WHEN vh.is_fulfilled THEN 'DELIVERED'
  WHEN vh.is_posted THEN 'CONFIRMED'
  ELSE 'RECEIVED' END`;

// ── Phase 3: editing, offers and pushing the lines back (§8) ───────────────

const round3 = (n: number): number => Math.round((Number(n) || 0) * 1000) / 1000;

/**
 * The store's own discount for `qty` of a SKU, from the order the customer
 * placed: the per-unit discount of that SKU's line, times the new quantity.
 * A SKU the customer never ordered (the salesman added it) has none.
 */
export function storeDiscountFor(original: StoreOrderLineIn[], skuCode: string, qty: number): number {
  const line = original.find((l) => l.skuCode === skuCode && Number(l.quantity) > 0);
  if (!line) return 0;
  const perUnit = Math.max(0, Number(line.discount ?? 0)) / Number(line.quantity);
  return round3(perUnit * Math.max(0, qty));
}

/** The price the customer saw for a SKU, when it was on their order. */
export function storePriceFor(original: StoreOrderLineIn[], skuCode: string): number | null {
  const line = original.find((l) => l.skuCode === skuCode);
  return line ? round3(line.unitPrice) : null;
}

/** A voucher line that only exists as a gift: its whole value is discounted away. */
export function isFreeVoucherLine(l: { itemQty: string | number; unitPrice: string | number; discountValue?: string | number | null }): boolean {
  const gross = round3(Number(l.itemQty) * Number(l.unitPrice));
  return gross > 0 && round3(Number(l.discountValue ?? 0)) >= gross;
}

/** One line as VanFlow pushes it back to the store: the SKU, quantity in its unit, price, whole-line discount. */
export interface StoreOrderLineOut {
  erpSkuId: string | null;
  skuCode: string;
  name: string;
  quantity: number;
  unitPrice: number;
  discount: number;
  /** A gift line (VanFlow offer): free of charge. */
  free: boolean;
}

/**
 * The voucher's lines in the store's terms. `skuOf` gives each line's ERP SKU
 * (base item → its item number; a unit row → the unit's ERP SKU code).
 */
export function toStoreLines(
  lines: Array<{ itemNumber: string; itemName?: string | null; itemQty: string | number; unitPrice: string | number; discountValue?: string | number | null; itemUnitId?: string | null }>,
  skuOf: (l: { itemNumber: string; itemUnitId?: string | null }) => { skuCode: string; erpSkuId: string | null },
): StoreOrderLineOut[] {
  return lines
    .filter((l) => Number(l.itemQty) > 0)
    .map((l) => {
      const sku = skuOf(l);
      return {
        erpSkuId: sku.erpSkuId,
        skuCode: sku.skuCode,
        name: l.itemName || l.itemNumber,
        quantity: round3(Number(l.itemQty)),
        unitPrice: round3(Number(l.unitPrice)),
        discount: round3(Math.max(0, Number(l.discountValue ?? 0))),
        free: isFreeVoucherLine(l),
      };
    });
}
