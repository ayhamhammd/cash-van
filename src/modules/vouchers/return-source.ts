/**
 * A salesman may return goods against ANY rep's sale to the same customer:
 * the shop does not care which van sold it, and the rep standing in front of
 * the goods is the one who takes them back. Two rules follow from that.
 */

/**
 * The phone's return picker asks for one customer's SALE vouchers
 * (`transKind=SALE&customerNumber=…`, optionally a `voucherNumber`). That
 * lookup is not scoped to the asking rep — every other voucher list is.
 */
export function isReturnSourceLookup(q: {
  transKind?: string | null;
  customerNumber?: string | null;
}): boolean {
  return q.transKind?.trim() === 'SALE' && !!q.customerNumber?.trim();
}

/**
 * Which store a return line goes back into.
 *
 * The rep's own sale: the store the sale left from (it is his van anyway, and
 * this keeps an office-entered return honest). Another rep's sale: the
 * returning rep's own store, the one the phone put on the line — the goods are
 * in HIS van now, so they must not land in the other rep's stock.
 */
export function returnLineStore(args: {
  saleStore: string | null | undefined;
  lineStore: string | null | undefined;
  saleUserCode: string | null | undefined;
  returnUserCode: string | null | undefined;
}): string | null {
  const otherRep =
    !!args.saleUserCode &&
    !!args.returnUserCode &&
    args.saleUserCode !== args.returnUserCode;
  if (otherRep && args.lineStore) return args.lineStore;
  return args.saleStore ?? args.lineStore ?? null;
}
