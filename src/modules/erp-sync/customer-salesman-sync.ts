/**
 * Whether a customer's salesman, as the ERP reports it on a pull, should change
 * VanFlow's — and if not, whether VanFlow's should be sent to the ERP instead.
 *
 * ## The direction that was missing
 *
 * VanFlow → ERP already works: every place a salesman changes here emits
 * `erp.customer.salesman`, and the outbox delivers it through the ERP's
 * `assign-salesmen`. ERP → VanFlow did not exist. The ERP's customer list has
 * always carried `salesmanCode` and the pull read past it, so a customer linked
 * in the ERP stayed unlinked here and the office did the same work twice.
 *
 * ## Why this applies CHANGES, not state
 *
 * Copying the ERP's value on every pull is the obvious fix and it is
 * destructive twice over:
 *
 *  1. Links made in VanFlow before the push existed never reached the ERP. On
 *     one client 1,102 customers had a salesman here and 6 there. "The ERP says
 *     nobody" would have cleared a thousand assignments on the first pull.
 *  2. A VanFlow edit reaches the ERP only when its push is delivered. A pull in
 *     between would write the OLD salesman back — and the push, which reads the
 *     customer when it sends, would then deliver that old value too. The edit
 *     would vanish with nothing recorded anywhere.
 *
 * So each customer remembers the code the ERP reported last time
 * (`erp_salesman_code` / `erp_salesman_seen_at`), and only a DIFFERENCE from
 * that is the ERP saying something new.
 *
 * ## The first pull
 *
 * There is nothing remembered yet, so there is no telling which side changed.
 * The rule, agreed with the business:
 *
 *  - VanFlow has nobody, the ERP has someone → take the ERP's.
 *  - VanFlow has someone, the ERP has nobody → VanFlow's never got there; send it.
 *  - Both have someone, and they differ     → VanFlow wins and is sent. It is
 *    where reps actually work their routes, and most links were made there.
 *
 * After that, the most recent change on either side wins.
 */

/** Salesman codes compare trimmed and case-insensitively, as the ERP's do. */
export function normalizeSalesmanCode(code: string | null | undefined): string | null {
  const c = (code ?? '').trim().toUpperCase();
  return c.length ? c : null;
}

export type SalesmanSyncDecision =
  /** The ERP sent no salesman field at all (an older ERP). Touch nothing. */
  | { kind: 'ignore' }
  /** Already agree, or nothing to do: leave VanFlow as it is. */
  | { kind: 'keep'; record: boolean }
  /** Take the ERP's salesman into VanFlow; `code` null clears it. */
  | { kind: 'apply'; code: string | null }
  /** VanFlow's is the one to keep; queue it for the ERP. */
  | { kind: 'push' }
  /** The ERP names a salesman VanFlow has no rep for. Leave it, try next pull. */
  | { kind: 'unknownRep'; code: string };

export function decideSalesmanSync(input: {
  /** `salesmanCode` as the ERP returned it; `undefined` when the field is absent. */
  erpCode: string | null | undefined;
  /** False until a pull has read this customer once. */
  seenBefore: boolean;
  /** The code the ERP reported on the previous pull. */
  lastSeen: string | null | undefined;
  /** The code of VanFlow's current rep for this customer, if any. */
  localCode: string | null | undefined;
  /**
   * A VanFlow change for this customer has not been delivered to the ERP yet —
   * pending, retrying, or refused and waiting in the sync inbox.
   */
  pushInFlight: boolean;
  /** Whether a VanFlow rep holds the ERP's code. */
  repExists: (code: string) => boolean;
}): SalesmanSyncDecision {
  // An ERP from before the field existed says nothing about salesmen. Reading
  // that as "nobody" is exactly the clearing described above.
  if (input.erpCode === undefined) return { kind: 'ignore' };

  const erp = normalizeSalesmanCode(input.erpCode);
  const local = normalizeSalesmanCode(input.localCode);
  const last = normalizeSalesmanCode(input.lastSeen);

  if (erp === local) return { kind: 'keep', record: true };

  // VanFlow has a change on its way. Applying the ERP's value now is the race
  // that loses the edit. Do not record either: once the push lands the ERP will
  // report VanFlow's value, and the next pull settles it as agreement.
  if (input.pushInFlight) return { kind: 'keep', record: false };

  const take = (): SalesmanSyncDecision =>
    erp === null || input.repExists(erp)
      ? { kind: 'apply', code: erp }
      : { kind: 'unknownRep', code: erp };

  if (!input.seenBefore) {
    if (local === null) return take();
    // VanFlow has a salesman and the ERP either has none or a different one.
    return { kind: 'push' };
  }

  // The ERP reports what it reported last time: nothing new came from it. The
  // difference is a VanFlow change, whose own push carries it.
  if (erp === last) return { kind: 'keep', record: true };

  // The ERP's value moved since the last pull: somebody changed it there.
  return take();
}
