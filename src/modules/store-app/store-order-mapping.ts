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
  voucher?: { isPosted: boolean; isFulfilled: boolean; deletedAt?: Date | string | null } | null;
}): StoreOrderStatus {
  if (o.cancelledAt) return 'CANCELLED';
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
  WHEN vh.id IS NULL OR vh.deleted_at IS NOT NULL THEN 'CANCELLED'
  WHEN vh.is_fulfilled THEN 'DELIVERED'
  WHEN vh.is_posted THEN 'CONFIRMED'
  ELSE 'RECEIVED' END`;
