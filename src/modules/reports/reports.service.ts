import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { ErpOutboxService } from '../erp-sync/erp-outbox.service';
import { CashAccountsService, SettleTransfers } from '../cash-accounts/cash-accounts.service';
import { SalesmanSettlement } from './entities/salesman-settlement.entity';
import { VoucherSummaryQuery } from './dto/voucher-summary.query';
import { StockRequestsReportQueryDto } from './dto/stock-requests-report.query';

/** One salesman's End-of-Day cash summary over a period (all money in fils). */
export interface EodRow {
  repId: string | null;
  repCode: string | null;
  repName: string | null;
  collectedCashFils: number;
  collectedChequeFils: number;
  cashSalesFils: number;
  creditSalesFils: number;
  cardSalesFils: number; // Visa — paid, but to the bank: never part of expected cash
  cashReturnsFils: number; // every return in the period, cash or credit — for the day's picture
  cashRefundsFils: number; // returns paid back in CASH from the van — taken off expected cash
  returnsCreditFils: number; // returns left as the customer's credit — shown, never cash
  totalDiscountFils: number;
  expectedCashFils: number; // cashSales + collectedCash − cashRefunds (may be negative)
  previousBalanceFils: number; // carried from settlements that ended before this period
  settledFils: number; // received in settlements of this period (already handed over)
  totalDueFils: number; // expectedCash + previousBalance − settled
  visitCount: number; // customer visits in range
  noActionVisitCount: number; // visits with no voucher AND no collection that day
  damagedQty: number; // damaged/expired units returned in the period (0 when the feature is off)
  lastSettledTo: string | null;
}

/**
 * What a rep still owes for a period: what he carried in, plus the period's
 * expected cash, less what he already handed over in a settlement of it. After
 * «تسوية» of the full amount this is 0, not the day's expected cash again.
 */
export function eodTotalDue(previousBalanceFils: number, expectedCashFils: number, settledFils: number): number {
  return previousBalanceFils + expectedCashFils - settledFils;
}

export interface EodResponse {
  from: string;
  to: string;
  rows: EodRow[];
  totals: Omit<EodRow, 'repId' | 'repCode' | 'repName' | 'lastSettledTo'>;
}

export interface Paged<T> {
  items: T[];
  total: number;
}

export interface SettlementRow {
  id: string;
  repId: string;
  repName: string | null;
  repCode: string | null;
  periodFrom: string;
  periodTo: string;
  expectedCashFils: string;
  collectedCashFils: string;
  collectedChequeFils: string;
  cashSalesFils: string;
  creditSalesFils: string;
  cardSalesFils: string;
  cashReturnsFils: string;
  cashRefundsFils: string;
  totalDiscountFils: string;
  previousBalanceFils: string;
  receivedFils: string;
  newBalanceFils: string;
  note: string | null;
  createdByUserId: string | null;
  createdAt: Date;
}

export interface EodLockResult {
  locked: boolean;
  lockedSince?: string;
  periodFrom?: string;
  periodTo?: string;
  settlementId?: string;
}

export interface BestItemRow {
  itemNumber: string;
  itemName: string;
  qty: string;
  /** Of [qty], how much was given away by an offer (priced at zero). */
  freeQty: string;
  amount: string;
  lines: number;
  /** Present only when the caller grouped by unit. */
  unitCode?: string;
  unitName?: string | null;
}

export interface VisitRow {
  id: string;
  visitedAt: Date;
  hadSale: boolean;
  visitNote: string | null;
  customerName: string | null;
  customerNumber: string | null;
  repName: string | null;
}

/** Aggregated KPI payload for the office dashboard home page. */
export interface DashboardOverview {
  date: string;
  /**
   * True when [date] is not today — the day-scoped figures describe that day,
   * but the point-in-time ones (open orders, total debt, low stock, active
   * reps) are CURRENT state and cannot be reconstructed for a past date. The
   * screen says so rather than passing today's debt off as history.
   */
  isHistorical: boolean;
  sales: {
    todayNet: number;
    todayCount: number;
    yesterdayNet: number;
    returnsTodayNet: number;
    returnsTodayCount: number;
    ordersTodayCount: number;
    openOrdersCount: number;
    /** Sales made ON ACCOUNT that day — a SALE carrying a CREDIT payment row. */
    creditTodayNet: number;
    creditTodayCount: number;
  };
  payments: { todayTotal: number; todayCash: number; todayCheque: number };
  visits: { today: number; todayWithSale: number; yesterday: number };
  customers: {
    active: number;
    total: number;
    newThisMonth: number;
    totalDebt: number;
    debtors: number;
  };
  cheques: { dueSoonCount: number; dueSoonAmount: number };
  stock: { lowStockCount: number };
  reps: { active: number };
}

export interface TrendPoint {
  date: string;
  salesNet: number;
  salesCount: number;
  returnsNet: number;
  paymentsTotal: number;
}

export interface TopCustomerRow {
  customerNumber: string;
  customerName: string;
  salesNet: number;
  vouchers: number;
  lastSaleAt: Date;
  totalDebt: number;
}

/**
 * One salesman's sales for a period, with the two sources kept apart.
 *
 * MONEY IS FILS, AND TAX-INCLUSIVE ON BOTH SIDES.
 *
 * That basis is not a preference — it is the one a target is measured on
 * (TargetsService sums voucher_headers.total, not net_total). A report that
 * explains a target and then states it on a different basis is worse than no
 * report: the rep reads two numbers for the same month and neither is wrong.
 * Mixing the two within one row would be worse still, because `totalFils` would
 * then add net-of-tax van money to tax-inclusive ERP money.
 */
export interface SalesmanSalesRow {
  repId: string;
  repCode: string | null;
  repName: string;
  /** Posted SALE vouchers this rep's own login raised. */
  vanTotalFils: number;
  vanVouchers: number;
  vanCustomers: number;
  /** Invoices the office raised in the ERP for customers this rep services. */
  erpTotalFils: number;
  erpInvoices: number;
  totalFils: number;
}

/** One document behind a salesman's figure — a van voucher or an ERP invoice. */
export interface SalesmanDocumentRow {
  /** VAN | ERP — which system produced it. */
  source: string;
  /**
   * What to ask for to open it: the voucher number for a van sale, the ERP's own
   * invoice id for an office one. The two systems identify a document
   * differently, and passing the wrong one back returns nothing rather than an
   * error, so they are kept apart from the human-readable `number`.
   */
  docId: string;
  number: string;
  /** YYYY-MM-DD. A calendar date, so ordering never shifts with the timezone. */
  docDate: string;
  customerName: string;
  netFils: number;
  totalFils: number;
  /** The ERP's own status. Null on a van voucher, which has no equivalent. */
  status: string | null;
}

/** One salesman and the slice of the customer book they carry. */
export interface CustomersByRepRow {
  repId: string;
  repCode: string | null;
  repName: string;
  repActive: boolean;
  customers: number;
  activeCustomers: number;
  /** What their customers owe, in fils. */
  totalDebtFils: number;
}

/** One customer under a salesman — or under nobody. */
export interface CustomerOfRepRow {
  customerId: string;
  customerNumber: string;
  customerName: string;
  phone: string | null;
  isActive: boolean;
  debtFils: number;
  creditLimitFils: number;
}

/** One line of a stock request: asked for, and what the office granted. */
export interface StockRequestReportLine {
  requestId: string;
  itemNumber: string;
  itemName: string;
  unitName: string | null;
  unitBaseQty: number;
  /** What the salesman asked for, in their chosen unit. */
  qtyOfUnit: number;
  /** The same amount in pool units. */
  baseQty: number;
  /** Granted, in pool units. Null while pending; 0 means this line was refused. */
  approvedBaseQty: number | null;
}

/** One stock request with who asked, who decided, and whether it arrived. */
export interface StockRequestReportRow {
  id: string;
  requestNumber: string;
  status: string;
  createdAt: Date;
  decidedAt: Date | null;
  /** When the office's transfer loaded the van. */
  transferredAt: Date | null;
  /** When the salesman confirmed he checked the goods. */
  receivedAt: Date | null;
  repId: string | null;
  repName: string | null;
  repCode: string | null;
  /** Who approved it — kept even if the approval was later taken back. */
  approverId: string | null;
  approverName: string | null;
  approvedAt: Date | null;
  /** Whoever made the last decision: the approver, or whoever rejected it. */
  reviewerId: string | null;
  reviewerName: string | null;
  note: string | null;
  decisionNote: string | null;
  vanStoreNumber: string;
  sourceStoreNumber: string | null;
  sourceStoreName: string | null;
  transferVoucherNumber: string | null;
  lines: StockRequestReportLine[];
}

/** Counts by status, over every filter EXCEPT status and received. */
export interface StockRequestReportSummary {
  total: number;
  pending: number;
  approved: number;
  transferred: number;
  received: number;
  rejected: number;
  cancelled: number;
}

export interface StockRequestsReport extends Paged<StockRequestReportRow> {
  summary: StockRequestReportSummary;
  /** Everyone who has approved or rejected a visible request — the filter's options. */
  reviewers: Array<{ id: string; name: string }>;
}

export interface RepLeaderboardRow {
  userCode: string;
  repName: string;
  repCode: string | null;
  salesNet: number;
  vouchers: number;
  customers: number;
  visits: number;
}

export interface LowStockRow {
  itemNumber: string;
  itemName: string;
  qty: number;
  reorderQty: number;
}

/** One [lng, lat] vertex of a trip path (downsampled for drawing). */
export type TripPathPoint = [number, number];

export interface TripRow {
  repId: string;
  repName: string;
  repCode: string | null;
  tripIndex: number;
  startAt: string;
  endAt: string;
  durationMin: number;
  distanceKm: number;
  avgSpeedKmh: number;
  maxSpeedKmh: number;
  points: number;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  /** Downsampled path ([lng, lat] pairs) so the client can draw the trip. */
  path: TripPathPoint[];
}

interface RawPing {
  repId: string;
  repName: string;
  repCode: string | null;
  lat: number;
  lng: number;
  t: number; // epoch ms
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(SalesmanSettlement)
    private readonly settlements: Repository<SalesmanSettlement>,
    private readonly erpOutbox: ErpOutboxService,
    private readonly cashAccounts: CashAccountsService,
  ) {}

  // ── End-of-Day cash reconciliation ─────────────────────────────────────────

  /** Raw per-salesman aggregates for [from, to]. Money in fils. */
  /**
   * Damaged/expired quarantine inventory per rep (the goods returned as damaged or
   * expired, kept out of sellable van stock). Rep-scoped. Feeds the
   * "Damaged Quantities Report for Sales Representatives".
   */
  async damagedQuantities(
    repId: string | undefined,
    visibleRepIds?: string[] | null,
  ): Promise<
    Array<{
      repId: string;
      repName: string | null;
      itemNumber: string;
      itemName: string | null;
      stockUnitCode: string;
      quantity: number;
    }>
  > {
    const rows: Array<Record<string, string | number | null>> = await this.ds.query(
      `
      SELECT r.id AS "repId", COALESCE(r.name_ar, r.name_en) AS "repName",
             ic.item_number AS "itemNumber", ic.name_ar AS "itemName",
             d.stock_unit_code AS "stockUnitCode", d.quantity AS "quantity"
        FROM damaged_stock d
        JOIN reps r ON r.id = d.rep_id
        JOIN item_cart ic ON ic.id = d.product_id
       WHERE d.quantity <> 0
         AND ($1::uuid IS NULL OR r.id = $1::uuid)
         AND ($2::uuid[] IS NULL OR r.id = ANY($2::uuid[]))
       ORDER BY r.name_ar, ic.name_ar
      `,
      [repId ?? null, visibleRepIds ?? null],
    );
    return rows.map((r) => ({
      repId: String(r.repId),
      repName: (r.repName as string | null) ?? null,
      itemNumber: String(r.itemNumber),
      itemName: (r.itemName as string | null) ?? null,
      stockUnitCode: String(r.stockUnitCode ?? ''),
      quantity: Number(r.quantity ?? 0),
    }));
  }

  private async eodRows(
    from: string,
    to: string,
    repId?: string,
    visibleRepIds?: string[] | null,
  ): Promise<EodRow[]> {
    const rows: Array<Record<string, string | null>> = await this.ds.query(
      `
      WITH coll AS (
        SELECT rep_id,
          COALESCE(SUM(amount) FILTER (WHERE method='cash'   AND status IN ('confirmed','deposited')),0) AS collected_cash,
          COALESCE(SUM(amount) FILTER (WHERE method='cheque' AND status IN ('confirmed','deposited')),0) AS collected_cheque
        FROM collections
        WHERE collected_at >= $1::date AND collected_at < ($2::date + 1)
        GROUP BY rep_id
      ),
      vp AS (
        SELECT r.id AS rep_id,
          COALESCE(SUM(ROUND(p.amount*1000)) FILTER (WHERE p.payment_type='CASH'   AND h.trans_kind='SALE'),0)   AS cash_sales,
          COALESCE(SUM(ROUND(p.amount*1000)) FILTER (WHERE p.payment_type='CREDIT' AND h.trans_kind='SALE'),0)   AS credit_sales,
          COALESCE(SUM(ROUND(p.amount*1000)) FILTER (WHERE p.payment_type='CARD'   AND h.trans_kind='SALE'),0)   AS card_sales,
          -- Every return, for the day's picture; then split by how the customer
          -- was paid back. Intake keeps a return CASH only for a salesman the
          -- office lets refund cash (vouchers/returns/return-payment), so a CASH
          -- return here is money that left the van. See docs/SPEC-cash-returns.md.
          COALESCE(SUM(ROUND(p.amount*1000)) FILTER (WHERE h.trans_kind='RETURN'),0) AS cash_returns,
          COALESCE(SUM(ROUND(p.amount*1000)) FILTER (WHERE h.trans_kind='RETURN' AND p.payment_type='CASH'),0) AS cash_refunds
        FROM payments p
        JOIN voucher_headers h ON h.voucher_number = p.voucher_number
        JOIN users u ON u.user_number = h.user_code
        JOIN reps  r ON r.user_id = u.id
        WHERE h.is_posted = true AND h.in_date >= $1::date AND h.in_date < ($2::date + 1)
          -- A delivery return the office approved (ERP-RET-…) is the original
          -- salesman's return in the reports, but not part of anyone's day: the
          -- goods went back to the ERP's warehouses, not through his van.
          AND h.voucher_number NOT LIKE 'ERP-RET-%'
        GROUP BY r.id
      ),
      disc AS (
        SELECT r.id AS rep_id,
          COALESCE(SUM(ROUND(h.total_discount_value*1000)),0) AS total_discount
        FROM voucher_headers h
        JOIN users u ON u.user_number = h.user_code
        JOIN reps  r ON r.user_id = u.id
        WHERE h.is_posted = true AND h.trans_kind='SALE'
          AND h.in_date >= $1::date AND h.in_date < ($2::date + 1)
        GROUP BY r.id
      ),
      -- What the rep carried INTO this period: the latest settlement that ended
      -- before it. The latest one overall already contains a settled period, so
      -- adding that period's expected cash on top counted it twice (BE-6).
      bal AS (
        SELECT DISTINCT ON (rep_id) rep_id, new_balance_fils
        FROM salesman_settlement
        WHERE period_to < $1::date
        ORDER BY rep_id, created_at DESC
      ),
      -- Money already handed over for this period: settlements inside it.
      setl AS (
        SELECT rep_id, COALESCE(SUM(received_fils), 0) AS settled
        FROM salesman_settlement
        WHERE period_from >= $1::date AND period_to <= $2::date
        GROUP BY rep_id
      ),
      last_settled AS (
        SELECT rep_id, MAX(period_to) AS period_to
        FROM salesman_settlement
        GROUP BY rep_id
      ),
      vis AS (
        SELECT v.rep_id,
          COUNT(*) AS visit_count,
          COUNT(*) FILTER (
            -- "no action" = visited but no collection AND no posted voucher
            -- for that customer on the same (local) day.
            WHERE NOT EXISTS (
              SELECT 1 FROM collections c
              WHERE c.rep_id = v.rep_id AND c.customer_id = v.customer_id
                AND c.collected_at::date = v.visited_at::date
            )
            AND NOT EXISTS (
              SELECT 1 FROM voucher_headers h2
              JOIN users u2 ON u2.user_number = h2.user_code
              JOIN reps  r2 ON r2.user_id = u2.id
              JOIN customers cu ON cu.customer_number = h2.customer_number
              WHERE r2.id = v.rep_id AND cu.id = v.customer_id
                AND h2.is_posted = true AND h2.in_date::date = v.visited_at::date
            )
          ) AS no_action_count
        FROM customer_visits v
        WHERE v.visited_at >= $1::date AND v.visited_at < ($2::date + 1)
        GROUP BY v.rep_id
      ),
      dmg AS (
        -- Damaged/expired units returned in the period per rep. When the feature is
        -- on, every RETURN is damaged/expired (the app limits the reason), so this
        -- is the RETURN line quantity; gated to 0 in the SELECT when the feature is off.
        SELECT r.id AS rep_id, ROUND(COALESCE(SUM(t.item_qty), 0))::int AS damaged_qty
        FROM voucher_headers h
        JOIN voucher_transactions t ON t.voucher_number = h.voucher_number
        JOIN users u ON u.user_number = h.user_code
        JOIN reps  r ON r.user_id = u.id
        WHERE h.is_posted = true AND h.trans_kind = 'RETURN'
          AND h.in_date >= $1::date AND h.in_date < ($2::date + 1)
          AND h.voucher_number NOT LIKE 'ERP-RET-%' -- not damaged units brought back on his van
        GROUP BY r.id
      )
      SELECT r.id AS "repId", r.code AS "repCode", r.name_ar AS "repName",
        COALESCE(coll.collected_cash,0)::bigint   AS "collectedCashFils",
        COALESCE(coll.collected_cheque,0)::bigint AS "collectedChequeFils",
        COALESCE(vp.cash_sales,0)::bigint         AS "cashSalesFils",
        COALESCE(vp.credit_sales,0)::bigint       AS "creditSalesFils",
        COALESCE(vp.card_sales,0)::bigint         AS "cardSalesFils",
        COALESCE(vp.cash_returns,0)::bigint       AS "cashReturnsFils",
        COALESCE(vp.cash_refunds,0)::bigint       AS "cashRefundsFils",
        COALESCE(disc.total_discount,0)::bigint   AS "totalDiscountFils",
        COALESCE(bal.new_balance_fils,0)::bigint  AS "previousBalanceFils",
        COALESCE(setl.settled,0)::bigint          AS "settledFils",
        COALESCE(vis.visit_count,0)::int          AS "visitCount",
        COALESCE(vis.no_action_count,0)::int      AS "noActionVisitCount",
        CASE WHEN (SELECT damaged_returns_enabled FROM app_settings WHERE id = 1)
             THEN COALESCE(dmg.damaged_qty, 0) ELSE 0 END::int AS "damagedQty",
        to_char(last_settled.period_to,'YYYY-MM-DD') AS "lastSettledTo"
      FROM reps r
      LEFT JOIN coll ON coll.rep_id = r.id
      LEFT JOIN vp   ON vp.rep_id   = r.id
      LEFT JOIN disc ON disc.rep_id = r.id
      LEFT JOIN bal  ON bal.rep_id  = r.id
      LEFT JOIN setl ON setl.rep_id = r.id
      LEFT JOIN last_settled ON last_settled.rep_id = r.id
      LEFT JOIN vis  ON vis.rep_id  = r.id
      LEFT JOIN dmg  ON dmg.rep_id  = r.id
      WHERE r.deleted_at IS NULL
        AND ($3::uuid IS NULL OR r.id = $3::uuid)
        -- Scope: null = unrestricted. An EMPTY array yields no rows, which is
        -- the correct answer for a supervisor with no salesmen assigned.
        AND ($4::uuid[] IS NULL OR r.id = ANY($4::uuid[]))
        AND (coll.rep_id IS NOT NULL OR vp.rep_id IS NOT NULL
             OR vis.rep_id IS NOT NULL OR dmg.rep_id IS NOT NULL
             OR COALESCE(bal.new_balance_fils,0) <> 0)
      ORDER BY r.name_ar
      `,
      [from, to, repId ?? null, visibleRepIds ?? null],
    );
    return rows.map((r) => {
      const n = (k: string) => Number(r[k] ?? 0);
      // A cash return paid the customer out of the van, so it comes off what the
      // rep should hand over. A credit return hands no money back and takes
      // nothing out of the drawer.
      const cashRefundsFils = n('cashRefundsFils');
      const expectedCashFils = n('cashSalesFils') + n('collectedCashFils') - cashRefundsFils;
      const previousBalanceFils = n('previousBalanceFils');
      const settledFils = n('settledFils');
      return {
        repId: r.repId,
        repCode: r.repCode,
        repName: r.repName,
        collectedCashFils: n('collectedCashFils'),
        collectedChequeFils: n('collectedChequeFils'),
        cashSalesFils: n('cashSalesFils'),
        creditSalesFils: n('creditSalesFils'),
        cardSalesFils: n('cardSalesFils'),
        cashReturnsFils: n('cashReturnsFils'),
        cashRefundsFils,
        returnsCreditFils: n('cashReturnsFils') - cashRefundsFils,
        totalDiscountFils: n('totalDiscountFils'),
        expectedCashFils,
        previousBalanceFils,
        settledFils,
        totalDueFils: eodTotalDue(previousBalanceFils, expectedCashFils, settledFils),
        visitCount: n('visitCount'),
        noActionVisitCount: n('noActionVisitCount'),
        damagedQty: n('damagedQty'),
        lastSettledTo: r.lastSettledTo,
      };
    });
  }

  /** End-of-Day report: per-salesman rows + totals. */
  async endOfDay(
    from: string,
    to: string,
    repId?: string,
    visibleRepIds?: string[] | null,
  ): Promise<EodResponse> {
    const rows = await this.eodRows(from, to, repId, visibleRepIds);
    const sum = (k: keyof EodRow) =>
      rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    return {
      from,
      to,
      rows,
      totals: {
        collectedCashFils: sum('collectedCashFils'),
        collectedChequeFils: sum('collectedChequeFils'),
        cashSalesFils: sum('cashSalesFils'),
        creditSalesFils: sum('creditSalesFils'),
        cardSalesFils: sum('cardSalesFils'),
        cashReturnsFils: sum('cashReturnsFils'),
        cashRefundsFils: sum('cashRefundsFils'),
        returnsCreditFils: sum('returnsCreditFils'),
        totalDiscountFils: sum('totalDiscountFils'),
        expectedCashFils: sum('expectedCashFils'),
        previousBalanceFils: sum('previousBalanceFils'),
        settledFils: sum('settledFils'),
        totalDueFils: sum('totalDueFils'),
        visitCount: sum('visitCount'),
        noActionVisitCount: sum('noActionVisitCount'),
        damagedQty: sum('damagedQty'),
      },
    };
  }

  /**
   * Record an End-of-Day settlement for one salesman: recompute the period's
   * aggregates server-side (never trust client numbers), write a settlement with
   * new_balance = previous + expected − received, and return it. Doesn't touch
   * any sale/collection.
   */
  async settle(
    dto: { repId: string; from: string; to: string; receivedFils: number; note?: string; transfers?: SettleTransfers },
    userId?: string,
  ): Promise<SalesmanSettlement> {
    if (dto.receivedFils < 0) throw new BadRequestException('receivedFils must be ≥ 0');
    const [row] = await this.eodRows(dto.from, dto.to, dto.repId);
    if (!row) throw new NotFoundException('No activity/rep for this period');
    // What is still owed for the period, less what is handed over now. A second
    // settlement of the same period settles only what the first one left.
    const newBalance = row.totalDueFils - dto.receivedFils;
    const saved = await this.settlements.save(
      this.settlements.create({
        repId: dto.repId,
        periodFrom: dto.from,
        periodTo: dto.to,
        expectedCashFils: String(row.expectedCashFils),
        collectedCashFils: String(row.collectedCashFils),
        collectedChequeFils: String(row.collectedChequeFils),
        cashSalesFils: String(row.cashSalesFils),
        creditSalesFils: String(row.creditSalesFils),
        cardSalesFils: String(row.cardSalesFils),
        cashReturnsFils: String(row.cashReturnsFils),
        cashRefundsFils: String(row.cashRefundsFils),
        totalDiscountFils: String(row.totalDiscountFils),
        // Stored so previous + expected − received = new still holds on the row.
        previousBalanceFils: String(row.previousBalanceFils - row.settledFils),
        receivedFils: String(dto.receivedFils),
        newBalanceFils: String(newBalance),
        note: dto.note ?? null,
        createdByUserId: userId ?? null,
      }),
    );
    // Post the settlement to the ERP as a GL journal (best-effort, non-blocking): the
    // main accounts recognise the full expected, the rep's account carries the shortfall.
    // Skipped (with a warning) when the rep or a main account isn't ERP-linked.
    // See docs/SPEC-rep-erp-accounts-settlement.md §4.
    try {
      const journal = await this.cashAccounts.buildSettlementJournal(saved.id);
      if (journal) {
        await this.erpOutbox.enqueue('REP_SETTLEMENT_JOURNAL', saved.id);
      } else {
        new Logger('Reports').warn(
          `settlement ${saved.id}: no ERP journal posted (rep or main account not linked)`,
        );
      }
    } catch (err) {
      new Logger('Reports').warn(
        `settlement ${saved.id}: journal enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return saved;
  }

  /** Settlement history with rep name/code (for the dedicated history page). */
  async listSettlements(
    q: {
      repId?: string;
      from?: string;
      to?: string;
    },
    visibleRepIds: string[] | null = null,
  ): Promise<SettlementRow[]> {
    // DataSource.query() requires PostgreSQL positional params ($1, $2…), not named ones.
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (q.repId) { params.push(q.repId);  conditions.push(`s.rep_id = $${params.length}`); }
    // Stacked on top of any repId filter, not instead of it — otherwise a scoped
    // user could read another supervisor's settlements by naming their rep.
    if (visibleRepIds !== null) {
      params.push(visibleRepIds);
      conditions.push(`s.rep_id = ANY($${params.length}::uuid[])`);
    }
    if (q.from)  { params.push(q.from);   conditions.push(`s.period_to >= $${params.length}`); }
    if (q.to)    { params.push(q.to);     conditions.push(`s.period_from <= $${params.length}`); }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    return this.ds.query<SettlementRow[]>(
      `SELECT
         s.id,
         s.rep_id                AS "repId",
         r.name_ar               AS "repName",
         r.code                  AS "repCode",
         s.period_from           AS "periodFrom",
         s.period_to             AS "periodTo",
         s.expected_cash_fils    AS "expectedCashFils",
         s.collected_cash_fils   AS "collectedCashFils",
         s.collected_cheque_fils AS "collectedChequeFils",
         s.cash_sales_fils       AS "cashSalesFils",
         s.credit_sales_fils     AS "creditSalesFils",
         s.card_sales_fils       AS "cardSalesFils",
         s.cash_returns_fils     AS "cashReturnsFils",
         s.cash_refunds_fils     AS "cashRefundsFils",
         s.total_discount_fils   AS "totalDiscountFils",
         s.previous_balance_fils AS "previousBalanceFils",
         s.received_fils         AS "receivedFils",
         s.new_balance_fils      AS "newBalanceFils",
         s.note,
         s.created_by_user_id    AS "createdByUserId",
         s.created_at            AS "createdAt"
       FROM salesman_settlement s
       LEFT JOIN reps r ON r.id = s.rep_id
       ${where}
       ORDER BY s.created_at DESC
       LIMIT 200`,
      params,
    );
  }

  /**
   * Check whether a rep's day is locked for new transactions.
   * A day is locked when a settlement covers it (period_from ≤ date ≤ period_to).
   * The mobile app calls this before allowing the salesman to create a voucher,
   * return, or collection.
   */
  async getEodLock(repId: string, date?: string): Promise<EodLockResult> {
    const checkDate = date ?? new Date().toISOString().slice(0, 10);
    const rows = await this.ds.query<Array<{
      id: string;
      createdAt: Date;
      periodFrom: string;
      periodTo: string;
    }>>(
      `SELECT id, created_at AS "createdAt", period_from AS "periodFrom", period_to AS "periodTo"
       FROM salesman_settlement
       WHERE rep_id = $1 AND period_from <= $2 AND period_to >= $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [repId, checkDate],
    );
    if (!rows.length) return { locked: false };
    const s = rows[0];
    return {
      locked: true,
      lockedSince: s.createdAt.toISOString(),
      periodFrom: s.periodFrom,
      periodTo: s.periodTo,
      settlementId: s.id,
    };
  }

  /** Best-selling items from posted SALE voucher lines (by quantity), optionally within N days. */
  /**
   * Items ranked by quantity sold, over a lookback window OR an explicit date range.
   *
   * `days` is the dashboard's rolling window ("last 30 days"). `dateFrom`/`dateTo`
   * are the handset's: a rep searching a report picks two dates, and a rolling
   * window cannot express "the first week of last month". Both are supported, and
   * an explicit range wins where both arrive, because it is the more specific
   * request.
   *
   * Placeholders are bound through a counter rather than written literally: the
   * filters are all optional, so their positions shift, and the previous version
   * recomputed `$3` by hand in four places.
   */
  async bestItems(
    offset = 0,
    limit = 25,
    days?: number,
    visibleRepIds: string[] | null = null,
    range: { dateFrom?: string; dateTo?: string; byUnit?: boolean } = {},
  ): Promise<Paged<BestItemRow>> {
    /** Builds the WHERE tail and its params, so the list and count queries agree. */
    const buildFilters = (params: unknown[]): string => {
      const bind = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      let sql = '';
      if (range.dateFrom) sql += ` AND h.in_date >= ${bind(range.dateFrom)}::date`;
      if (range.dateTo) sql += ` AND h.in_date <= ${bind(range.dateTo)}::date`;
      // The rolling window only applies when no explicit range was named.
      if (!range.dateFrom && !range.dateTo && days) {
        sql += ` AND h.in_date >= CURRENT_DATE - (${bind(days)}::int - 1)`;
      }
      if (visibleRepIds !== null) {
        sql += ` AND h.user_code IN (SELECT code FROM reps WHERE id = ANY(${bind(visibleRepIds)}::uuid[]))`;
      }
      return sql;
    };

    // ONE ROW PER UNIT, when the caller asks for it.
    //
    // The dashboard's widget ranks items and wants one row each. The handset's
    // report cannot: an item sells in several units, and an offer commonly gives a
    // piece free against a carton sold, so grouping on the item alone turns those
    // into ONE row that is part-free at a blended rate — which is neither of the two
    // things that happened. Opt-in, so the dashboard's existing rows do not move.
    const groupBy = range.byUnit
      ? 't.item_number, COALESCE(t.unit_code, \'\')'
      : 't.item_number';
    const unitCols = range.byUnit
      ? `COALESCE(t.unit_code, '') AS "unitCode",
              MAX(t.unit_name) AS "unitName",`
      : '';

    const listParams: unknown[] = [offset, limit];
    const listFilters = buildFilters(listParams);
    const items: BestItemRow[] = await this.ds.query(
      `SELECT t.item_number AS "itemNumber",
              MAX(t.item_name) AS "itemName",
              ${unitCols}
              COALESCE(SUM(t.item_qty::numeric), 0) AS "qty",
              -- What was GIVEN AWAY. Reporting 15 sold when 3 were giveaways
              -- misstates the item's real rate to anyone judging performance off
              -- this screen.
              --
              -- Keyed off the line NET, not a zero unit price. An offer's gift is
              -- priced at zero, but a bonus a supervisor approved is priced normally
              -- and fully discounted — so the old filter counted it as sold, while
              -- the handset (which reads the same report offline off a full
              -- discount) counted it as free. total is the post-discount net, so
              -- both kinds of free land on the same side of it. Guarded on qty so a
              -- zero-quantity line is not a giveaway of nothing.
              COALESCE(
                SUM(t.item_qty::numeric)
                  FILTER (WHERE t.total::numeric = 0 AND t.item_qty::numeric > 0),
                0
              ) AS "freeQty",
              COALESCE(SUM(t.net_total::numeric), 0) AS "amount",
              COUNT(*)::int AS "lines"
         FROM voucher_transactions t
         JOIN voucher_headers h ON h.voucher_number = t.voucher_number
        WHERE h.is_posted = true AND t.trans_kind = 'SALE'${listFilters}
        GROUP BY ${groupBy}
        ORDER BY SUM(t.item_qty::numeric) DESC
        OFFSET $1 LIMIT $2`,
      listParams,
    );

    const countParams: unknown[] = [];
    const countFilters = buildFilters(countParams);
    const totalRows: Array<{ c: number }> = await this.ds.query(
      `SELECT COUNT(*)::int AS c FROM (
         SELECT 1 FROM voucher_transactions t
         JOIN voucher_headers h ON h.voucher_number = t.voucher_number
         WHERE h.is_posted = true AND t.trans_kind = 'SALE'${countFilters}
         GROUP BY ${groupBy}) x`,
      countParams,
    );
    return { items, total: totalRows[0]?.c ?? 0 };
  }

  /** Customer visits across all reps, newest first. */
/**
   * New customers over a window, split by where they came from.
   *
   * The headline number the office wants is "how many did Find Customers get
   * us" — which is why customers carries `source` as a column rather than the
   * report joining back through prospects.matched_customer_id per row.
   *
   * Rep-scoped like every other report: a scoped user sees only their own
   * salesmen's customers.
   */
  async newCustomers(
    from: string,
    to: string,
    visibleRepIds: string[] | null = null,
  ): Promise<{
    totals: { source: string; count: number }[];
    byRep: { repId: string | null; repName: string | null; source: string; count: number }[];
  }> {
    // `to` is inclusive: a user asking for 01→31 means the whole of the 31st,
    // so compare against the day after rather than midnight on the 31st.
    const scoped = visibleRepIds !== null;
    const params: unknown[] = [from, to];
    let repFilter = '';
    if (scoped) {
      params.push(visibleRepIds);
      repFilter = ` AND c.rep_id = ANY($3::uuid[])`;
    }

    const totals = await this.ds.query(
      `SELECT c.source AS source, count(*)::int AS count
         FROM customers c
        WHERE c.deleted_at IS NULL
          AND c.created_at >= $1::date
          AND c.created_at < ($2::date + 1)${repFilter}
        GROUP BY c.source
        ORDER BY count DESC`,
      params,
    );

    const byRep = await this.ds.query(
      `SELECT c.rep_id::text AS "repId",
              COALESCE(r.name_ar, r.name_en) AS "repName",
              c.source AS source,
              count(*)::int AS count
         FROM customers c
         LEFT JOIN reps r ON r.id = c.rep_id AND r.deleted_at IS NULL
        WHERE c.deleted_at IS NULL
          AND c.created_at >= $1::date
          AND c.created_at < ($2::date + 1)${repFilter}
        GROUP BY c.rep_id, r.name_ar, r.name_en, c.source
        ORDER BY count DESC`,
      params,
    );

    return { totals, byRep };
  }

  /**
   * Customer visits, newest first, optionally within a date range.
   *
   * The range exists for the handset: a rep's visit report asks "which of my
   * customers did I call on between these two dates", and without it the only
   * answer the server could give was "the most recent N, whenever they were" —
   * which is not a report, and is why that screen was still built from the
   * device's own invoices.
   *
   * Bounds are inclusive days compared against the timestamp, so `dateTo` is
   * taken to the END of its day; a bare date would otherwise drop everything
   * visited during the last day, today's included.
   */
  async visits(
    offset = 0,
    limit = 25,
    visibleRepIds: string[] | null = null,
    range: { dateFrom?: string; dateTo?: string } = {},
  ): Promise<Paged<VisitRow>> {
    /** WHERE tail + params, built once so the list and the count cannot disagree. */
    const buildFilters = (params: unknown[]): string => {
      const bind = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      let sql = ` AND (${bind(visibleRepIds ?? null)}::uuid[] IS NULL OR v.rep_id = ANY($${params.length}::uuid[]))`;
      if (range.dateFrom) sql += ` AND v.visited_at >= ${bind(range.dateFrom)}::date`;
      if (range.dateTo) {
        sql += ` AND v.visited_at < (${bind(range.dateTo)}::date + INTERVAL '1 day')`;
      }
      return sql;
    };

    const listParams: unknown[] = [offset, limit];
    const listFilters = buildFilters(listParams);
    const items: VisitRow[] = await this.ds.query(
      `SELECT v.id::text AS id,
              v.visited_at AS "visitedAt",
              v.had_sale AS "hadSale",
              v.visit_note AS "visitNote",
              c.customer_name AS "customerName",
              c.customer_number AS "customerNumber",
              r.name_ar AS "repName"
         FROM customer_visits v
         LEFT JOIN customers c ON c.id = v.customer_id
         LEFT JOIN reps r ON r.id = v.rep_id
        WHERE TRUE${listFilters}
        ORDER BY v.visited_at DESC
        OFFSET $1 LIMIT $2`,
      listParams,
    );
    // Count scoped and ranged too: either one left off would page a rep into
    // empty rows, or promise more than the list can show.
    const countParams: unknown[] = [];
    const countFilters = buildFilters(countParams);
    const totalRows: Array<{ c: number }> = await this.ds.query(
      `SELECT COUNT(*)::int AS c FROM customer_visits v WHERE TRUE${countFilters}`,
      countParams,
    );
    return { items, total: totalRows[0]?.c ?? 0 };
  }

  /** Today's customer visits that did NO business (had_sale=false) — who was visited
   *  without a transaction, with customer + rep names (newest first). */
  async noTransactionVisitsToday(visibleRepIds: string[] | null = null): Promise<VisitRow[]> {
    return this.ds.query(
      `SELECT v.id::text AS id,
              v.visited_at AS "visitedAt",
              v.had_sale AS "hadSale",
              v.visit_note AS "visitNote",
              c.customer_name AS "customerName",
              c.customer_number AS "customerNumber",
              r.name_ar AS "repName"
         FROM customer_visits v
         LEFT JOIN customers c ON c.id = v.customer_id
         LEFT JOIN reps r ON r.id = v.rep_id
        WHERE v.had_sale = false AND v.visited_at >= CURRENT_DATE
          AND ($1::uuid[] IS NULL OR v.rep_id = ANY($1::uuid[]))
        ORDER BY v.visited_at DESC`,
      [visibleRepIds ?? null],
    );
  }

  /**
   * One aggregated KPI payload for the dashboard home page (today vs yesterday).
   *
   * @param visibleRepIds null = company-wide; an array (possibly empty) limits
   *   every figure to those salesmen. See docs/SPEC-rep-scoped-users.md.
   *
   * Each sub-query reaches the rep differently, and getting that wrong would
   * silently leak another supervisor's numbers:
   *   voucher_headers  → by rep CODE (user_code), not id — hence the sub-select
   *   collections / customer_visits / customers → by rep_id directly
   *   payment_cheques  → no rep column at all; reached through the customer
   *   item_balance     → no rep dimension; see the comment at that query
   */
  /**
   * The dashboard payload, for TODAY or for any day in the past.
   *
   * `asOf` anchors every day-scoped figure: sales, returns, orders raised,
   * collections, visits and credit sales all describe that day, and "yesterday"
   * becomes the day before it. The anchor is a parameter rather than
   * CURRENT_DATE so one query shape serves both cases — a second historical
   * code path would drift from the live one the first time either changed.
   *
   * What CANNOT move with it: open orders, total debt, low stock and active rep
   * counts are current state with no history to read. They are returned as they
   * stand and `isHistorical` tells the screen to label them, which is honest;
   * silently showing today's debt under yesterday's date would not be.
   */
  async dashboard(
    visibleRepIds: string[] | null = null,
    asOf?: string,
  ): Promise<DashboardOverview> {
    const scope = visibleRepIds ?? null;
    // Null → CURRENT_DATE inside SQL, so "today" stays the database's day and
    // does not drift with the API server's clock.
    const day = asOf && /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? asOf : null;
    const [salesRows, openOrderRows, payRows, visitRows, custRows, chequeRows, lowStockRows, repRows] =
      await Promise.all([
        this.ds.query(
          // The window is [day-1, day+1): "yesterday" is everything below the
          // anchor, "today" everything from it up to the next midnight. Without
          // the upper bound a past date would sweep in every sale since.
          `WITH anchor AS (SELECT COALESCE($2::date, CURRENT_DATE) AS d)
           SELECT
              COALESCE(SUM(h.net_total::numeric) FILTER (WHERE h.trans_kind = 'SALE'   AND h.in_date >= a.d), 0)::float8 AS "todayNet",
              COUNT(*)                           FILTER (WHERE h.trans_kind = 'SALE'   AND h.in_date >= a.d)::int        AS "todayCount",
              COALESCE(SUM(h.net_total::numeric) FILTER (WHERE h.trans_kind = 'SALE'   AND h.in_date <  a.d), 0)::float8 AS "yesterdayNet",
              COALESCE(SUM(h.net_total::numeric) FILTER (WHERE h.trans_kind = 'RETURN' AND h.in_date >= a.d), 0)::float8 AS "returnsTodayNet",
              COUNT(*)                           FILTER (WHERE h.trans_kind = 'RETURN' AND h.in_date >= a.d)::int        AS "returnsTodayCount",
              COUNT(*)                           FILTER (WHERE h.trans_kind = 'ORDER'  AND h.in_date >= a.d)::int        AS "ordersTodayCount",
              -- On account: a SALE carrying a CREDIT payment row. EXISTS, not a
              -- join — a split sale has several payment rows and a join would
              -- count its value once per row.
              COALESCE(SUM(h.net_total::numeric) FILTER (
                WHERE h.trans_kind = 'SALE' AND h.in_date >= a.d
                  AND EXISTS (SELECT 1 FROM payments p
                               WHERE p.voucher_number = h.voucher_number
                                 AND p.payment_type = 'CREDIT')), 0)::float8 AS "creditTodayNet",
              COUNT(*) FILTER (
                WHERE h.trans_kind = 'SALE' AND h.in_date >= a.d
                  AND EXISTS (SELECT 1 FROM payments p
                               WHERE p.voucher_number = h.voucher_number
                                 AND p.payment_type = 'CREDIT'))::int          AS "creditTodayCount"
            FROM voucher_headers h CROSS JOIN anchor a
           WHERE h.is_posted = true AND h.deleted_at IS NULL
             AND h.in_date >= a.d - 1 AND h.in_date < a.d + 1
             AND ($1::uuid[] IS NULL
                  OR h.user_code IN (SELECT code FROM reps WHERE id = ANY($1::uuid[])))`,
          [scope, day],
        ),
        this.ds.query(
          `SELECT COUNT(*)::int AS c
             FROM voucher_headers
            WHERE trans_kind = 'ORDER' AND is_fulfilled = false AND deleted_at IS NULL
              AND ($1::uuid[] IS NULL
                   OR user_code IN (SELECT code FROM reps WHERE id = ANY($1::uuid[])))`,
          [scope],
        ),
        this.ds.query(
          // "Collected today" = actual collection receipts (the collections table),
          // NOT sales-voucher payment lines. amount is fils → JOD major. Only money
          // actually collected (confirmed/deposited), excluding pending/bounced.
          `WITH anchor AS (SELECT COALESCE($2::date, CURRENT_DATE) AS d)
           SELECT
              COALESCE(SUM(amount), 0)::float8 / 1000                                   AS "todayTotal",
              COALESCE(SUM(amount) FILTER (WHERE method = 'cash'),   0)::float8 / 1000   AS "todayCash",
              COALESCE(SUM(amount) FILTER (WHERE method = 'cheque'), 0)::float8 / 1000   AS "todayCheque"
            FROM collections c CROSS JOIN anchor a
           WHERE c.status IN ('confirmed','deposited')
             AND c.collected_at >= a.d AND c.collected_at < a.d + 1
             AND ($1::uuid[] IS NULL OR c.rep_id = ANY($1::uuid[]))`,
          [scope, day],
        ),
        this.ds.query(
          `WITH anchor AS (SELECT COALESCE($2::date, CURRENT_DATE) AS d)
           SELECT
              COUNT(*) FILTER (WHERE v.visited_at >= a.d)::int                      AS "today",
              COUNT(*) FILTER (WHERE v.visited_at >= a.d AND v.had_sale)::int       AS "todayWithSale",
              COUNT(*) FILTER (WHERE v.visited_at <  a.d)::int                      AS "yesterday"
            FROM customer_visits v CROSS JOIN anchor a
           WHERE v.visited_at >= a.d - 1 AND v.visited_at < a.d + 1
             AND ($1::uuid[] IS NULL OR v.rep_id = ANY($1::uuid[]))`,
          [scope, day],
        ),
        this.ds.query(
          `SELECT
              COUNT(*) FILTER (WHERE is_active)::int AS "active",
              COUNT(*)::int AS "total",
              COUNT(*) FILTER (WHERE created_at >= date_trunc('month', CURRENT_DATE))::int AS "newThisMonth",
              COALESCE(SUM(total_debt::numeric) FILTER (WHERE total_debt::numeric > 0), 0)::float8 AS "totalDebt",
              COUNT(*) FILTER (WHERE total_debt::numeric > 0)::int AS "debtors"
            FROM customers
           WHERE deleted_at IS NULL
             AND ($1::uuid[] IS NULL OR rep_id = ANY($1::uuid[]))`,
          [scope],
        ),
        this.ds.query(
          `WITH anchor AS (SELECT COALESCE($2::date, CURRENT_DATE) AS d)
           SELECT COUNT(*)::int AS "dueSoonCount",
                  COALESCE(SUM(amount::numeric), 0)::float8 AS "dueSoonAmount"
             FROM payment_cheques CROSS JOIN anchor a
            WHERE deleted_at IS NULL
              AND due_date >= a.d AND due_date < a.d + 8
              -- payment_cheques carries no rep_id; the owning salesman is a
              -- property of the CUSTOMER the cheque came from.
              AND ($1::uuid[] IS NULL OR customer_number IN (
                    SELECT customer_number FROM customers
                     WHERE rep_id = ANY($1::uuid[]) AND deleted_at IS NULL))`,
          [scope, day],
        ),
        // NOT scoped: item_balance has no rep dimension — stock sits in a
        // warehouse/van by stock_number, with no mapping back to a salesman.
        // Low stock is a company inventory fact, and showing a supervisor a
        // reorder warning for the whole business is correct, not a leak.
        this.ds.query(
          `SELECT COUNT(*)::int AS c FROM (
             SELECT b.item_number
               FROM item_balance b
               JOIN item_cart ic ON ic.item_number = b.item_number
              WHERE ic.deleted_at IS NULL AND ic.is_active = true AND ic.reorder_qty > 0
              GROUP BY b.item_number, ic.reorder_qty
             HAVING COALESCE(SUM(b.qty), 0) <= ic.reorder_qty) x`,
        ),
        this.ds.query(
          `SELECT COUNT(*)::int AS c FROM reps
            WHERE deleted_at IS NULL AND is_active = true
              AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))`,
          [scope],
        ),
      ]);

    const s = salesRows[0] ?? {};
    const p = payRows[0] ?? {};
    const v = visitRows[0] ?? {};
    const c = custRows[0] ?? {};
    const q = chequeRows[0] ?? {};
    const today = new Date().toISOString().slice(0, 10);
    return {
      date: day ?? today,
      isHistorical: !!day && day !== today,
      sales: {
        todayNet: s.todayNet ?? 0,
        todayCount: s.todayCount ?? 0,
        yesterdayNet: s.yesterdayNet ?? 0,
        returnsTodayNet: s.returnsTodayNet ?? 0,
        returnsTodayCount: s.returnsTodayCount ?? 0,
        ordersTodayCount: s.ordersTodayCount ?? 0,
        openOrdersCount: openOrderRows[0]?.c ?? 0,
        creditTodayNet: s.creditTodayNet ?? 0,
        creditTodayCount: s.creditTodayCount ?? 0,
      },
      payments: {
        todayTotal: p.todayTotal ?? 0,
        todayCash: p.todayCash ?? 0,
        todayCheque: p.todayCheque ?? 0,
      },
      visits: {
        today: v.today ?? 0,
        todayWithSale: v.todayWithSale ?? 0,
        yesterday: v.yesterday ?? 0,
      },
      customers: {
        active: c.active ?? 0,
        total: c.total ?? 0,
        newThisMonth: c.newThisMonth ?? 0,
        totalDebt: c.totalDebt ?? 0,
        debtors: c.debtors ?? 0,
      },
      cheques: {
        dueSoonCount: q.dueSoonCount ?? 0,
        dueSoonAmount: q.dueSoonAmount ?? 0,
      },
      stock: { lowStockCount: lowStockRows[0]?.c ?? 0 },
      reps: { active: repRows[0]?.c ?? 0 },
    };
  }

  /** Daily sales / returns / payments series for the last N days (zero-filled). */
  async salesTrend(days = 30, visibleRepIds: string[] | null = null): Promise<TrendPoint[]> {
    return this.ds.query(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS "date",
              COALESCE(s."salesNet", 0)     AS "salesNet",
              COALESCE(s."salesCount", 0)   AS "salesCount",
              COALESCE(s."returnsNet", 0)   AS "returnsNet",
              COALESCE(p."paymentsTotal", 0) AS "paymentsTotal"
         FROM generate_series(CURRENT_DATE - ($1::int - 1), CURRENT_DATE, interval '1 day') AS d(day)
         LEFT JOIN (
            SELECT in_date::date AS day,
                   COALESCE(SUM(net_total::numeric) FILTER (WHERE trans_kind = 'SALE'),   0)::float8 AS "salesNet",
                   COUNT(*)                         FILTER (WHERE trans_kind = 'SALE')::int          AS "salesCount",
                   COALESCE(SUM(net_total::numeric) FILTER (WHERE trans_kind = 'RETURN'), 0)::float8 AS "returnsNet"
              FROM voucher_headers
             WHERE is_posted = true AND deleted_at IS NULL
               AND in_date >= CURRENT_DATE - ($1::int - 1)
               AND ($2::uuid[] IS NULL
                    OR user_code IN (SELECT code FROM reps WHERE id = ANY($2::uuid[])))
             GROUP BY in_date::date) s ON s.day = d.day
         LEFT JOIN (
            -- collection receipts per day (fils → JOD major), not sales-voucher payments
            SELECT collected_at::date AS day,
                   COALESCE(SUM(amount), 0)::float8 / 1000 AS "paymentsTotal"
              FROM collections
             WHERE status IN ('confirmed','deposited')
               AND collected_at >= CURRENT_DATE - ($1::int - 1)
               AND ($2::uuid[] IS NULL OR rep_id = ANY($2::uuid[]))
             GROUP BY collected_at::date) p ON p.day = d.day
        ORDER BY d.day`,
      [days, visibleRepIds ?? null],
    );
  }

  /** Top customers by posted SALE net total over the last N days. */
  async topCustomers(
    days = 30,
    limit = 10,
    visibleRepIds: string[] | null = null,
  ): Promise<TopCustomerRow[]> {
    return this.ds.query(
      `SELECT c.customer_number AS "customerNumber",
              c.customer_name   AS "customerName",
              COALESCE(SUM(h.net_total::numeric), 0)::float8 AS "salesNet",
              COUNT(*)::int     AS "vouchers",
              MAX(h.in_date)    AS "lastSaleAt",
              c.total_debt::float8 AS "totalDebt"
         FROM voucher_headers h
         JOIN customers c ON c.customer_number = h.customer_number
        WHERE h.is_posted = true AND h.deleted_at IS NULL
          AND h.trans_kind = 'SALE'
          AND h.in_date >= CURRENT_DATE - ($1::int - 1)
          AND ($3::uuid[] IS NULL
               OR h.user_code IN (SELECT code FROM reps WHERE id = ANY($3::uuid[])))
        GROUP BY c.customer_number, c.customer_name, c.total_debt
        ORDER BY SUM(h.net_total::numeric) DESC
        LIMIT $2`,
      [days, limit, visibleRepIds ?? null],
    );
  }

  /**
   * A single salesman's commission for a date range: gross sales, returns, the
   * net of the two, and the commission due at the rep's saved rate.
   *
   * Net-of-returns is the base by design — a rep is not paid on goods that came
   * back. Money is JOD major, matching salesNet elsewhere. Rep-scoped: a scoped
   * viewer asking for a rep outside their scope gets no rows and a zeroed sheet
   * rather than another rep's numbers.
   */
  async repCommission(
    repId: string,
    from: string,
    to: string,
    visibleRepIds: string[] | null = null,
  ): Promise<{
    repId: string;
    repName: string | null;
    repCode: string | null;
    from: string;
    to: string;
    commissionPct: number;
    salesNet: number;
    returnsNet: number;
    netOfReturns: number;
    vouchers: number;
    returnsCount: number;
    commissionAmount: number;
  }> {
    // Scope guard: an out-of-scope rep is reported as an empty sheet, not denied
    // and not another rep's figures.
    const inScope = visibleRepIds === null || visibleRepIds.includes(repId);

    const rep = await this.ds.query(
      `SELECT r.id, COALESCE(r.name_ar, r.name_en) AS "repName",
              r.code AS "repCode", r.commission_pct::float8 AS "commissionPct"
         FROM reps r WHERE r.id = $1 AND r.deleted_at IS NULL`,
      [repId],
    );
    const meta = rep[0] ?? { repName: null, repCode: null, commissionPct: 0 };
    const commissionPct = Number(meta.commissionPct) || 0;

    const empty = {
      repId,
      repName: meta.repName ?? null,
      repCode: meta.repCode ?? null,
      from,
      to,
      commissionPct,
      salesNet: 0,
      returnsNet: 0,
      netOfReturns: 0,
      vouchers: 0,
      returnsCount: 0,
      commissionAmount: 0,
    };
    if (!inScope) return empty;

    // `to` inclusive → compare against the day after. Sales and returns split by
    // trans_kind in one pass, joined rep→user_code the same way the leaderboard does.
    const rows = await this.ds.query(
      `SELECT
         COALESCE(SUM(h.net_total::numeric) FILTER (WHERE h.trans_kind = 'SALE'), 0)::float8   AS "salesNet",
         COALESCE(SUM(h.net_total::numeric) FILTER (WHERE h.trans_kind = 'RETURN'), 0)::float8 AS "returnsNet",
         COUNT(*) FILTER (WHERE h.trans_kind = 'SALE')::int   AS "vouchers",
         COUNT(*) FILTER (WHERE h.trans_kind = 'RETURN')::int AS "returnsCount"
         FROM voucher_headers h
         JOIN users u ON u.user_number = h.user_code
         JOIN reps  r ON r.user_id = u.id AND r.deleted_at IS NULL
        WHERE r.id = $1
          AND h.is_posted = true AND h.deleted_at IS NULL
          AND h.trans_kind IN ('SALE', 'RETURN')
          AND h.in_date >= $2::date
          AND h.in_date < ($3::date + 1)`,
      [repId, from, to],
    );
    const r = rows[0] ?? {};
    const salesNet = Number(r.salesNet) || 0;
    const returnsNet = Number(r.returnsNet) || 0;
    const netOfReturns = salesNet - returnsNet;
    return {
      ...empty,
      salesNet,
      returnsNet,
      netOfReturns,
      vouchers: Number(r.vouchers) || 0,
      returnsCount: Number(r.returnsCount) || 0,
      // Round to fils (3 dp) so the printed amount is exact money, not a float tail.
      commissionAmount: Math.round(netOfReturns * commissionPct * 10) / 1000,
    };
  }

  /** Rep performance leaderboard (sales, vouchers, distinct customers, visits) over N days. */
/**
   * What each salesman sold from the van in a period.
   *
   * Van sales only. Invoices the office raises in the ERP are not the
   * salesman's selling and are left out; an office invoice generated from his
   * own ORDER is already here, as the ERP- sale it became.
   *
   * The ERP-side fields stay in the row shape at zero so an older dashboard
   * reading them draws an empty column rather than breaking.
   *
   * Returns every ACTIVE rep, including those who sold nothing — a salesman with
   * a blank row is the point of a report like this, and omitting them makes the
   * quiet ones invisible.
   */
  async salesmanSales(
    from: string,
    to: string,
    visibleRepIds: string[] | null = null,
  ): Promise<SalesmanSalesRow[]> {
    return this.ds.query(
      `SELECT r.id                              AS "repId",
              r.code                            AS "repCode",
              COALESCE(r.name_ar, r.name_en, '')AS "repName",
              COALESCE(v.total_fils, 0)::float8 AS "vanTotalFils",
              COALESCE(v.vouchers, 0)::int      AS "vanVouchers",
              COALESCE(v.customers, 0)::int     AS "vanCustomers",
              0::float8                         AS "erpTotalFils",
              0::int                            AS "erpInvoices",
              COALESCE(v.total_fils, 0)::float8 AS "totalFils"
         FROM reps r
         LEFT JOIN users u ON u.id = r.user_id
         LEFT JOIN (
           SELECT h.user_code,
                  SUM(ROUND(h.total::numeric * 1000))::bigint     AS total_fils,
                  COUNT(*)::int                                    AS vouchers,
                  COUNT(DISTINCT h.customer_number)::int           AS customers
             FROM voucher_headers h
            WHERE h.is_posted = true AND h.deleted_at IS NULL
              AND h.trans_kind = 'SALE'
              AND h.in_date >= $1::date AND h.in_date < ($2::date + 1)
            GROUP BY h.user_code
         ) v ON v.user_code = u.user_number
        WHERE r.deleted_at IS NULL AND r.is_active = true
          AND ($3::uuid[] IS NULL OR r.id = ANY($3::uuid[]))
        ORDER BY COALESCE(v.total_fils, 0) DESC,
                 COALESCE(r.name_ar, r.name_en, '') ASC`,
      [from, to, visibleRepIds ?? null],
    );
  }

  /** The van sales behind one salesman's figure, newest first. */
  async salesmanDocuments(
    repId: string,
    from: string,
    to: string,
  ): Promise<SalesmanDocumentRow[]> {
    return this.ds.query(
      `SELECT 'VAN'                                       AS "source",
              h.voucher_number                            AS "docId",
              h.voucher_number                            AS "number",
              h.in_date::text                             AS "docDate",
              COALESCE(c.customer_name, h.customer_number, '—') AS "customerName",
              ROUND(h.net_total::numeric * 1000)::float8  AS "netFils",
              ROUND(h.total::numeric * 1000)::float8      AS "totalFils",
              NULL::text                                  AS "status"
         FROM voucher_headers h
         JOIN users u ON u.user_number = h.user_code
         JOIN reps r ON r.user_id = u.id AND r.deleted_at IS NULL
         LEFT JOIN customers c ON c.customer_number = h.customer_number
        WHERE r.id = $1::uuid
          AND h.is_posted = true AND h.deleted_at IS NULL
          AND h.trans_kind = 'SALE'
          AND h.in_date >= $2::date AND h.in_date < ($3::date + 1)
        ORDER BY h.in_date DESC, h.voucher_number DESC`,
      [repId, from, to],
    );
  }

/**
   * Stock (goods) requests with their decisions, newest first.
   *
   * One row per request: the salesman who asked, who approved it, who rejected
   * it (while pending, or after approving it and before receipt), when, from
   * which warehouse, and whether the goods reached the van. The lines ride along so the office can see what was asked for against
   * what was granted — a partial approval is the case this report is read for.
   *
   * "Received" is the request's own state, not an inference: it turns `received`
   * when the salesman confirms the goods are on the van, or when the office
   * attaches the transfer that fulfilled it. `received=no` means APPROVED and not
   * yet received; pending, rejected and cancelled requests can never be received,
   * so they belong to neither answer.
   *
   * The summary counts ignore the status and received filters on purpose: they
   * describe the salesman / approver / date selection, so ticking "received"
   * still shows how many are waiting.
   *
   * Soft-deleted requests are left out, matching the queue the office cleared
   * them from.
   */
  async stockRequests(
    q: StockRequestsReportQueryDto,
    visibleRepIds: string[] | null = null,
  ): Promise<StockRequestsReport> {
    /**
     * WHERE tail + params, built once per query so the list, the count and the
     * summary cannot disagree. `narrow` adds the status/received filters, which
     * the summary leaves out.
     */
    const buildFilters = (params: unknown[], narrow: boolean): string => {
      const bind = (v: unknown): string => {
        params.push(v);
        return `$${params.length}`;
      };
      let sql = ` AND sr.deleted_at IS NULL`;
      sql += ` AND (${bind(visibleRepIds ?? null)}::uuid[] IS NULL OR sr.rep_id = ANY($${params.length}::uuid[]))`;
      if (q.dateFrom) sql += ` AND sr.created_at >= ${bind(q.dateFrom)}::date`;
      if (q.dateTo) sql += ` AND sr.created_at < (${bind(q.dateTo)}::date + INTERVAL '1 day')`;
      if (q.repId) sql += ` AND sr.rep_id = ${bind(q.repId)}::uuid`;
      // Approved OR rejected by this person: a request approved by one manager
      // and taken back by another belongs to both of their decisions.
      if (q.reviewerId) {
        const who = bind(q.reviewerId);
        sql += ` AND (sr.approved_by = ${who}::uuid OR sr.reviewer_user = ${who}::uuid)`;
      }
      if (narrow) {
        if (q.received === 'yes') sql += ` AND sr.status IN ('transferred', 'received')`;
        if (q.received === 'no') sql += ` AND sr.status = 'approved'`;
        if (q.status) sql += ` AND sr.status = ${bind(q.status)}`;
      }
      return sql;
    };

    const listParams: unknown[] = [q.offset ?? 0, q.limit ?? 25];
    const listFilters = buildFilters(listParams, true);
    const rows: Array<Omit<StockRequestReportRow, 'lines'>> = await this.ds.query(
      `SELECT sr.id::text AS id,
              sr.request_number AS "requestNumber",
              sr.status,
              sr.created_at AS "createdAt",
              sr.decided_at AS "decidedAt",
              sr.transferred_at AS "transferredAt",
              sr.received_at AS "receivedAt",
              sr.rep_id::text AS "repId",
              COALESCE(r.name_ar, r.name_en, req.name) AS "repName",
              r.code AS "repCode",
              sr.approved_by::text AS "approverId",
              app.name AS "approverName",
              sr.approved_at AS "approvedAt",
              sr.reviewer_user::text AS "reviewerId",
              rev.name AS "reviewerName",
              sr.note,
              sr.decision_note AS "decisionNote",
              sr.van_store_number AS "vanStoreNumber",
              sr.source_store_number AS "sourceStoreNumber",
              (SELECT w.wh_name FROM warehouses w
                WHERE w.wh_number = sr.source_store_number LIMIT 1) AS "sourceStoreName",
              sr.transfer_voucher_number AS "transferVoucherNumber"
         FROM stock_requests sr
         LEFT JOIN reps r ON r.id = sr.rep_id
         LEFT JOIN users req ON req.id = sr.requester_user
         LEFT JOIN users rev ON rev.id = sr.reviewer_user
         LEFT JOIN users app ON app.id = sr.approved_by
        WHERE TRUE${listFilters}
        ORDER BY sr.created_at DESC, sr.request_number DESC
        OFFSET $1 LIMIT $2`,
      listParams,
    );

    const lines: StockRequestReportLine[] = rows.length
      ? await this.ds.query(
          `SELECT i.request_id::text AS "requestId",
                  i.item_number AS "itemNumber",
                  i.item_name AS "itemName",
                  i.unit_name AS "unitName",
                  i.unit_base_qty AS "unitBaseQty",
                  i.qty_of_unit::float8 AS "qtyOfUnit",
                  i.base_qty::float8 AS "baseQty",
                  i.approved_base_qty::float8 AS "approvedBaseQty"
             FROM stock_request_items i
            WHERE i.request_id = ANY($1::uuid[])
            ORDER BY i.item_name, i.item_number`,
          [rows.map((r) => r.id)],
        )
      : [];
    const linesOf = new Map<string, StockRequestReportLine[]>();
    for (const l of lines) {
      const list = linesOf.get(l.requestId) ?? [];
      list.push(l);
      linesOf.set(l.requestId, list);
    }

    const countParams: unknown[] = [];
    const countFilters = buildFilters(countParams, true);
    const [{ c: total }]: Array<{ c: number }> = await this.ds.query(
      `SELECT COUNT(*)::int AS c FROM stock_requests sr WHERE TRUE${countFilters}`,
      countParams,
    );

    const summaryParams: unknown[] = [];
    const summaryFilters = buildFilters(summaryParams, false);
    const byStatus: Array<{ status: string; c: number }> = await this.ds.query(
      `SELECT sr.status, COUNT(*)::int AS c
         FROM stock_requests sr
        WHERE TRUE${summaryFilters}
        GROUP BY sr.status`,
      summaryParams,
    );
    const summary: StockRequestReportSummary = {
      total: 0,
      pending: 0,
      approved: 0,
      transferred: 0,
      received: 0,
      rejected: 0,
      cancelled: 0,
    };
    for (const { status, c } of byStatus) {
      summary.total += c;
      if (status in summary) summary[status as keyof StockRequestReportSummary] = c;
    }

    // The filter offers whoever has approved or rejected a request this viewer
    // can see — not every user who COULD decide one, most of whom never have.
    const reviewers: Array<{ id: string; name: string }> = await this.ds.query(
      `SELECT DISTINCT u.id::text AS id, u.name
         FROM stock_requests sr
         JOIN users u ON u.id = sr.approved_by OR u.id = sr.reviewer_user
        WHERE sr.deleted_at IS NULL
          AND ($1::uuid[] IS NULL OR sr.rep_id = ANY($1::uuid[]))
        ORDER BY u.name`,
      [visibleRepIds ?? null],
    );

    return {
      items: rows.map((r) => ({ ...r, lines: linesOf.get(r.id) ?? [] })),
      total,
      summary,
      reviewers,
    };
  }

  /**
   * How the customer book is divided between the salesmen.
   *
   * Answers two questions on one screen: who is carrying how much of the book,
   * and — the one that costs money — who is carrying customers nobody can serve.
   *
   * A customer whose rep_id points at a salesman who has been DELETED is
   * reported separately from one with no salesman at all. Both are unserved, but
   * they are different mistakes with different fixes: the first is a deletion
   * that left its customers behind, the second is a customer nobody has been
   * given yet. Rolled together they look like one problem and get one wrong fix.
   *
   * Both also matter beyond tidiness: the salesman report and the commission
   * target key on rep_id, so every customer in either bucket contributes to
   * nobody's figures.
   */
  async customersByRep(
    visibleRepIds: string[] | null = null,
  ): Promise<CustomersByRepRow[]> {
    return this.ds.query(
      `SELECT r.id                                   AS "repId",
              r.code                                 AS "repCode",
              COALESCE(r.name_ar, r.name_en, '')     AS "repName",
              r.is_active                            AS "repActive",
              COUNT(c.id)::int                       AS "customers",
              COUNT(c.id) FILTER (WHERE c.is_active)::int AS "activeCustomers",
              COALESCE(SUM(c.total_debt), 0)::float8 AS "totalDebtFils"
         FROM reps r
         LEFT JOIN customers c
                ON c.rep_id = r.id AND c.deleted_at IS NULL
        WHERE r.deleted_at IS NULL
          AND ($1::uuid[] IS NULL OR r.id = ANY($1::uuid[]))
        GROUP BY r.id, r.code, r.name_ar, r.name_en, r.is_active
        ORDER BY COUNT(c.id) DESC, COALESCE(r.name_ar, r.name_en, '') ASC`,
      [visibleRepIds ?? null],
    );
  }

  /**
   * The customers nobody can serve: no salesman, or one that no longer exists.
   *
   * Only for an unrestricted viewer. A scoped supervisor sees their own team's
   * customers; an unassigned customer belongs to no team, so showing them to one
   * supervisor and not another would be arbitrary.
   */
  async unassignedCustomerCounts(): Promise<{
    noRep: number;
    orphanedRep: number;
    noRepDebtFils: number;
    orphanedDebtFils: number;
  }> {
    const [row] = await this.ds.query(
      `SELECT COUNT(*) FILTER (WHERE c.rep_id IS NULL)::int                AS "noRep",
              COUNT(*) FILTER (WHERE c.rep_id IS NOT NULL AND r.id IS NULL)::int AS "orphanedRep",
              COALESCE(SUM(c.total_debt) FILTER (WHERE c.rep_id IS NULL), 0)::float8 AS "noRepDebtFils",
              COALESCE(SUM(c.total_debt) FILTER (WHERE c.rep_id IS NOT NULL AND r.id IS NULL), 0)::float8 AS "orphanedDebtFils"
         FROM customers c
         LEFT JOIN reps r ON r.id = c.rep_id AND r.deleted_at IS NULL
        WHERE c.deleted_at IS NULL`,
    );
    return row;
  }

  /**
   * The customers behind one row.
   *
   * `repId` names a salesman; the two words name the buckets instead — 'none'
   * for customers with no salesman, 'orphaned' for customers pointing at one who
   * has been deleted. They are words rather than a null because a null in a
   * query string is indistinguishable from a parameter somebody forgot to send,
   * and that difference decides whether this returns a few rows or the lot.
   */
  async customersForRep(repId: string): Promise<CustomerOfRepRow[]> {
    const where =
      repId === 'none'
        ? `c.rep_id IS NULL`
        : repId === 'orphaned'
          ? `c.rep_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM reps r WHERE r.id = c.rep_id AND r.deleted_at IS NULL)`
          : `c.rep_id = $1::uuid`;

    return this.ds.query(
      `SELECT c.id                                   AS "customerId",
              c.customer_number                      AS "customerNumber",
              COALESCE(c.customer_name, c.name_ar, '') AS "customerName",
              c.phone                                AS "phone",
              c.is_active                            AS "isActive",
              COALESCE(c.total_debt, 0)::float8      AS "debtFils",
              COALESCE(c.credit_limit, 0)::float8    AS "creditLimitFils"
         FROM customers c
        WHERE c.deleted_at IS NULL AND ${where}
        ORDER BY COALESCE(c.customer_name, c.name_ar, '') ASC
        LIMIT 2000`,
      repId === 'none' || repId === 'orphaned' ? [] : [repId],
    );
  }

  async repLeaderboard(
    days = 30,
    limit = 10,
    visibleRepIds: string[] | null = null,
  ): Promise<RepLeaderboardRow[]> {
    return this.ds.query(
      `SELECT u.user_number AS "userCode",
              COALESCE(r.name_ar, u.name) AS "repName",
              r.code AS "repCode",
              COALESCE(SUM(h.net_total::numeric), 0)::float8 AS "salesNet",
              COUNT(*)::int AS "vouchers",
              COUNT(DISTINCT h.customer_number)::int AS "customers",
              COALESCE((SELECT COUNT(*)::int FROM customer_visits v
                         WHERE v.rep_id = r.id
                           AND v.visited_at >= CURRENT_DATE - ($1::int - 1)), 0) AS "visits"
         FROM voucher_headers h
         JOIN users u ON u.user_number = h.user_code
         LEFT JOIN reps r ON r.user_id = u.id AND r.deleted_at IS NULL
        WHERE h.is_posted = true AND h.deleted_at IS NULL
          AND h.trans_kind = 'SALE'
          AND h.in_date >= CURRENT_DATE - ($1::int - 1)
          -- r.id, not user_code: this query already joins reps, and a voucher
          -- from a user with no rep row must not slip through a scoped view.
          AND ($3::uuid[] IS NULL OR r.id = ANY($3::uuid[]))
        GROUP BY u.user_number, u.name, r.id, r.name_ar, r.code
        ORDER BY SUM(h.net_total::numeric) DESC
        LIMIT $2`,
      [days, limit, visibleRepIds ?? null],
    );
  }

  /** Items at or below their reorder quantity (total qty across all stores). */
  async lowStock(limit = 25): Promise<LowStockRow[]> {
    return this.ds.query(
      `SELECT b.item_number AS "itemNumber",
              MAX(b.item_name) AS "itemName",
              COALESCE(SUM(b.qty), 0)::float8 AS "qty",
              ic.reorder_qty AS "reorderQty"
         FROM item_balance b
         JOIN item_cart ic ON ic.item_number = b.item_number
        WHERE ic.deleted_at IS NULL AND ic.is_active = true AND ic.reorder_qty > 0
        GROUP BY b.item_number, ic.reorder_qty
       HAVING COALESCE(SUM(b.qty), 0) <= ic.reorder_qty
        ORDER BY COALESCE(SUM(b.qty), 0)::float8 / NULLIF(ic.reorder_qty, 0)::float8 ASC
        LIMIT $1`,
      [limit],
    );
  }

  /**
   * Segment each rep's GPS pings for a given day into trips. A trip is a run of
   * movement; it ends when the van sits still (within STOP_RADIUS_M for
   * STOP_DWELL_MS) or the signal drops (gap > GAP_MS). Tiny/noise segments are
   * discarded. Works for both real (parking gaps) and continuous-ping data.
   */
  async repTrips(
    date: string,
    repId?: string,
    visibleRepIds: string[] | null = null,
  ): Promise<TripRow[]> {
    const params: unknown[] = [date];
    let repFilter = '';
    if (repId) {
      params.push(repId);
      repFilter = `AND e.rep_id = $${params.length}`;
    }
    // Appended after the optional repId so the placeholder number is whatever
    // position it actually lands in — hardcoding $2 here breaks when repId is absent.
    if (visibleRepIds !== null) {
      params.push(visibleRepIds);
      repFilter += ` AND e.rep_id = ANY($${params.length}::uuid[])`;
    }
    const pings: RawPing[] = await this.ds.query(
      `SELECT e.rep_id AS "repId",
              COALESCE(r.name_ar, r.code, '—') AS "repName",
              r.code AS "repCode",
              e.lat AS "lat",
              e.lng AS "lng",
              (EXTRACT(EPOCH FROM e.recorded_at) * 1000)::float8 AS "t"
         FROM rep_location_events e
         JOIN reps r ON r.id = e.rep_id
        WHERE e.recorded_at >= $1::date
          AND e.recorded_at <  ($1::date + INTERVAL '1 day')
          ${repFilter}
        ORDER BY e.rep_id, e.recorded_at ASC`,
      params,
    );

    const STOP_RADIUS_M = 80;
    const STOP_DWELL_MS = 5 * 60_000;
    const GAP_MS = 15 * 60_000;
    const MIN_TRIP_M = 150;

    // Group pings per rep (already ordered by rep then time).
    const byRep = new Map<string, RawPing[]>();
    for (const p of pings) {
      const list = byRep.get(p.repId);
      if (list) list.push(p);
      else byRep.set(p.repId, [p]);
    }

    const trips: TripRow[] = [];
    for (const list of byRep.values()) {
      const repTripCount = { n: 0 };
      let segment: RawPing[] = [];
      let anchor: RawPing | null = null;

      const flush = () => {
        const built = this.buildTrip(segment, repTripCount, MIN_TRIP_M);
        if (built) trips.push(built);
        segment = [];
        anchor = null;
      };

      for (const p of list) {
        if (segment.length === 0) {
          segment = [p];
          anchor = p;
          continue;
        }
        const prev = segment[segment.length - 1]!;
        if (p.t - prev.t > GAP_MS) {
          flush();
          segment = [p];
          anchor = p;
          continue;
        }
        const fromAnchor = haversineMeters(anchor!.lat, anchor!.lng, p.lat, p.lng);
        if (fromAnchor <= STOP_RADIUS_M) {
          // Still parked near the anchor — a confirmed dwell ends the trip.
          if (p.t - anchor!.t >= STOP_DWELL_MS) {
            flush();
            segment = [p];
            anchor = p;
          } else {
            segment.push(p);
          }
        } else {
          // Moved on — advance the anchor and keep building the trip.
          anchor = p;
          segment.push(p);
        }
      }
      flush();
    }

    // Newest trips first across the whole fleet.
    trips.sort((a, b) => (a.startAt < b.startAt ? 1 : -1));
    return trips;
  }

  private buildTrip(
    seg: RawPing[],
    repTripCount: { n: number },
    minTripM: number,
  ): TripRow | null {
    if (seg.length < 2) return null;
    // Ignore physically impossible jumps (GPS glitches / overlapping sources):
    // a van won't exceed ~140 km/h, so faster legs are noise and don't count.
    const MAX_PLAUSIBLE_KMH = 140;
    let distM = 0;
    let maxSpeedKmh = 0;
    for (let i = 1; i < seg.length; i++) {
      const a = seg[i - 1]!;
      const b = seg[i]!;
      const d = haversineMeters(a.lat, a.lng, b.lat, b.lng);
      const dtH = (b.t - a.t) / 3_600_000;
      if (dtH <= 0) continue;
      const legKmh = d / 1000 / dtH;
      if (legKmh > MAX_PLAUSIBLE_KMH) continue; // skip the glitch leg
      distM += d;
      maxSpeedKmh = Math.max(maxSpeedKmh, legKmh);
    }
    if (distM < minTripM) return null;

    const first = seg[0]!;
    const last = seg[seg.length - 1]!;
    const durationMin = (last.t - first.t) / 60_000;
    const distanceKm = distM / 1000;
    const avgSpeedKmh = durationMin > 0 ? distanceKm / (durationMin / 60) : 0;

    // Downsample the path to ≤120 vertices for drawing.
    const step = Math.max(1, Math.ceil(seg.length / 120));
    const path: TripPathPoint[] = [];
    for (let i = 0; i < seg.length; i += step) {
      path.push([round6(seg[i]!.lng), round6(seg[i]!.lat)]);
    }
    if (path[path.length - 1]![0] !== round6(last.lng)) {
      path.push([round6(last.lng), round6(last.lat)]);
    }

    repTripCount.n += 1;
    return {
      repId: first.repId,
      repName: first.repName,
      repCode: first.repCode,
      tripIndex: repTripCount.n,
      startAt: new Date(first.t).toISOString(),
      endAt: new Date(last.t).toISOString(),
      durationMin: Math.round(durationMin * 10) / 10,
      distanceKm: Math.round(distanceKm * 100) / 100,
      avgSpeedKmh: Math.round(avgSpeedKmh * 10) / 10,
      maxSpeedKmh: Math.round(maxSpeedKmh * 10) / 10,
      points: seg.length,
      startLat: round6(first.lat),
      startLng: round6(first.lng),
      endLat: round6(last.lat),
      endLng: round6(last.lng),
      path,
    };
  }

  /**
   * Voucher summary: the filtered vouchers plus the footer totals.
   *
   * Totals come from their OWN aggregate query rather than by summing the
   * returned rows. The row list is capped so a year-wide range cannot exhaust
   * memory, and totals summed from a capped list would quietly under-report — a
   * footer that disagrees with the books is worse than no footer at all.
   *
   * Only POSTED vouchers count: a draft has not happened yet, and counting one
   * would make this disagree with the ERP.
   */
  async voucherSummary(
    q: VoucherSummaryQuery,
    visibleRepIds: string[] | null = null,
  ): Promise<VoucherSummaryReport> {
    const from = q.from ?? new Date().toISOString().slice(0, 10);
    const to = q.to ?? from;

    // One shared WHERE for both queries, so the rows and the footer can never
    // drift apart and describe different sets of vouchers.
    const params: unknown[] = [from, to];
    const where: string[] = [
      'h.deleted_at IS NULL',
      'h.is_posted = true',
      'h.in_date >= $1::date',
      'h.in_date < ($2::date + 1)',
    ];
    if (q.repId) {
      params.push(q.repId);
      where.push(`r.id = $${params.length}`);
    }
    // Joins the shared WHERE so the rows AND the footer totals are both scoped —
    // separate predicates here would let the footer total a wider set than the
    // rows it sits under.
    if (visibleRepIds !== null) {
      params.push(visibleRepIds);
      where.push(`r.id = ANY($${params.length}::uuid[])`);
    }
    if (q.transKind === 'COLLECTION') {
      // Nothing in voucher_headers can match; short-circuit rather than run a
      // scan guaranteed to return nothing.
      where.push('1 = 0');
    } else if (q.transKind && q.transKind !== 'ALL') {
      params.push(q.transKind);
      where.push(`h.trans_kind = $${params.length}`);
    } else {
      // "All" means all SALES documents, not every voucher in the system. A
      // stock load (IN) or a van transfer is not something a sales report should
      // total — including them made the net disagree with the day's takings.
      where.push(`h.trans_kind IN ('SALE', 'RETURN', 'ORDER')`);
    }
    // CREDIT = at least one on-account payment. CARD = paid by card and nothing
    // on account. CASH = everything else (cash, cheque, transfer).
    //
    // Credit wins over card: a sale that is part card, part on account is a sale
    // with money still owed, and that is what the credit filter is opened to
    // find. Card is its own bucket rather than part of CASH, because the rep does
    // not hold that money — it went to the bank through the terminal — and a
    // report that lists a Visa sale under cash sends someone looking for it in
    // the rep's drawer.
    const isCredit = `EXISTS (SELECT 1 FROM payments p WHERE p.voucher_number = h.voucher_number AND p.payment_type = 'CREDIT')`;
    const isCard = `EXISTS (SELECT 1 FROM payments p WHERE p.voucher_number = h.voucher_number AND p.payment_type = 'CARD')`;
    if (q.payment === 'CREDIT') where.push(isCredit);
    else if (q.payment === 'CARD') where.push(`${isCard} AND NOT ${isCredit}`);
    else if (q.payment === 'CASH') where.push(`NOT ${isCredit} AND NOT ${isCard}`);

    // Per-voucher line roll-up.
    //
    // The report used to read voucher_headers.total_discount_value, which holds
    // ONLY the voucher-level discount — so a sale that discounted every item and
    // nothing at the header reported 0.000 given away. INV-4000020 on the client
    // server is exactly that: four lines at 0.100 each, reported as no discount.
    //
    // voucher_transactions.discount_value is the RESOLVED per-line figure — the
    // line's own discount PLUS its share of the header discount (see
    // VouchersService, where it is written as lineDiscountFils + headerShareFils,
    // and voucher-calc, which forces the shares to sum to exactly the header
    // amount). Summing it therefore gives the WHOLE discount; adding the header
    // column on top would count the voucher-level part twice.
    //
    // tobacco_net_tax_fils is integer FILS while every header money column is
    // JOD, so it is converted here and nowhere else.
    const lineRollup = `
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(t.discount_value), 0)                 AS line_discount,
               COALESCE(SUM(t.tobacco_net_tax_fils), 0) / 1000.0  AS tobacco_tax,
               COALESCE(
                 SUM(t.unit_price * COALESCE(t.qty_of_unit, t.item_qty)), 0
               )                                                  AS line_gross
          FROM voucher_transactions t
         WHERE t.voucher_number = h.voucher_number
      ) ld ON true`;

    const joins = `
      FROM voucher_headers h
      LEFT JOIN users u ON u.user_number = h.user_code
      LEFT JOIN reps  r ON r.user_id = u.id
      LEFT JOIN customers c ON c.customer_number = h.customer_number
      ${lineRollup}
      WHERE ${where.join(' AND ')}`;

    // The lines are the source of truth for the discount. The header column is
    // only a fallback for a voucher with no line discounts recorded at all — an
    // older document, or a header-only discount written before the shares were
    // pushed down to the lines. When the lines DO carry discounts their sum
    // already includes the header share, so the fallback can never double-count.
    const discountExpr = `COALESCE(NULLIF(COALESCE(ld.line_discount, 0), 0), h.total_discount_value)`;

    // SUB-TOTAL — one rule, and it depends on the installation's tax mode:
    //
    //   INCLUSIVE  net_total - total_tax
    //              The entered price already contains the tax, so stripping the
    //              tax content out of the grand total IS the pre-tax figure. The
    //              discount is already inside that price and must NOT be added
    //              back — doing so reported a sub-total the customer never saw.
    //
    //   EXCLUSIVE  Σ(unit_price × qty)
    //              Prices exclude tax, so the sub-total is simply what the items
    //              cost before discount and before tax is added on top.
    //
    // Read from app_settings rather than passed in, so the grouped totals below
    // use exactly the same expression as the rows. The subquery is uncorrelated,
    // so Postgres evaluates it once as an InitPlan, not per row.
    //
    // qty_of_unit is the quantity in the unit the price is quoted in; item_qty
    // (base pieces) is the fallback for rows written before units were recorded.
    const taxModeExpr = `(SELECT s.tax_calc_method FROM app_settings s LIMIT 1)`;
    const subTotalExpr = `CASE WHEN ${taxModeExpr} = 'INCLUSIVE'
                               THEN (h.net_total - h.total_tax)
                               ELSE COALESCE(ld.line_gross, 0)
                          END`;

    const rowsRaw: Array<Record<string, string | null>> = await this.ds.query(
      `SELECT h.id::text      AS "id",
              h.voucher_number AS "docNumber",
              h.in_date        AS "inDate",
              h.trans_kind     AS "docType",
              h.user_code      AS "userCode",
              COALESCE(r.name_ar, r.name_en)                  AS "repName",
              h.customer_number                               AS "customerNumber",
              COALESCE(c.name_ar, c.customer_name, c.name_en) AS "customerName",
              CASE WHEN ${isCredit} THEN 'CREDIT' WHEN ${isCard} THEN 'CARD' ELSE 'CASH' END AS "payment",
              ${subTotalExpr}        AS "subTotal",
              h.total_tax            AS "totalTax",
              COALESCE(ld.tobacco_tax, 0) AS "tobaccoTax",
              ${discountExpr}        AS "totalDiscount",
              h.net_total            AS "netTotal"
       ${joins}
       ORDER BY h.in_date ASC, h.voucher_number ASC
       LIMIT ${VOUCHER_SUMMARY_ROW_CAP}`,
      params,
    );

    const totalsRaw: Array<Record<string, string>> = await this.ds.query(
      `SELECT COUNT(*)::int                                 AS "count",
              COALESCE(SUM(${subTotalExpr}), 0)             AS "subTotal",
              COALESCE(SUM(h.total_tax), 0)                 AS "totalTax",
              COALESCE(SUM(COALESCE(ld.tobacco_tax, 0)), 0) AS "tobaccoTax",
              COALESCE(SUM(${discountExpr}), 0)             AS "totalDiscount",
              COALESCE(SUM(h.net_total), 0)                 AS "netTotal"
       ${joins}`,
      params,
    );

    const collections = await this.collectionsBreakdown(from, to, q.repId);

    const voucherRows: VoucherSummaryRow[] = rowsRaw.map((r) => ({
      id: r.id as string,
      docType: r.docType as string,
      docNumber: r.docNumber as string,
      inDate: new Date(r.inDate as string),
      userCode: r.userCode ?? null,
      repName: r.repName ?? null,
      customerNumber: r.customerNumber ?? null,
      customerName: r.customerName ?? null,
      payment: (r.payment as string) ?? 'CASH',
      subTotal: Number(r.subTotal ?? 0),
      totalTax: Number(r.totalTax ?? 0),
      tobaccoTax: Number(r.tobaccoTax ?? 0),
      totalDiscount: Number(r.totalDiscount ?? 0),
      netTotal: Number(r.netTotal ?? 0),
    }));

    // Collections join the same list unless the caller asked for one voucher
    // kind — "show me returns" should not also hand back receipts.
    const wantsCollections =
      !q.transKind || q.transKind === 'ALL' || q.transKind === 'COLLECTION';
    const collectionRows = wantsCollections
      ? await this.collectionRows(from, to, q.repId, q.payment)
      : [];

    // One list, in time order, so a sale and the money taken against it sit next
    // to each other instead of in two panels to correlate by eye.
    const merged = [...voucherRows, ...collectionRows].sort(
      (a, b) => a.inDate.getTime() - b.inDate.getTime(),
    );

    const t = totalsRaw[0] ?? {};
    return {
      rows: merged,
      totals: {
        count: Number(t.count ?? 0),
        subTotal: Number(t.subTotal ?? 0),
        totalTax: Number(t.totalTax ?? 0),
        tobaccoTax: Number(t.tobaccoTax ?? 0),
        totalDiscount: Number(t.totalDiscount ?? 0),
        netTotal: Number(t.netTotal ?? 0),
      },
      collections,
    };
  }

  /**
   * Collections as report rows, so receipts sit in the same table as vouchers.
   *
   * A collection has no tax or discount — those stay 0 and the amount lands in
   * netTotal, which is what the money column means for a receipt.
   *
   * The cash/credit filter maps onto the METHOD: cash collections are cash, and
   * cheques and transfers are treated as the non-cash side. Bounced ones are
   * excluded here exactly as they are from the footer, so the list and the total
   * can never disagree.
   */
  private async collectionRows(
    from: string,
    to: string,
    repId?: string,
    payment?: string,
  ): Promise<VoucherSummaryRow[]> {
    const params: unknown[] = [from, to];
    const where: string[] = [
      'col.collected_at >= $1::date',
      'col.collected_at < ($2::date + 1)',
      `col.status <> 'bounced'`,
    ];
    if (repId) {
      params.push(repId);
      where.push(`col.rep_id = $${params.length}`);
    }
    if (payment === 'CASH') where.push(`col.method = 'cash'`);
    else if (payment === 'CREDIT') where.push(`col.method <> 'cash'`);
    // A collection is never taken by card, so the Visa filter shows none — left
    // unhandled it fell through to no condition and listed every collection.
    else if (payment === 'CARD') where.push('1 = 0');

    const rows: Array<Record<string, string | null>> = await this.ds.query(
      `SELECT col.id::text          AS "id",
              col.collection_number AS "docNumber",
              col.collected_at      AS "inDate",
              col.method            AS "method",
              col.amount            AS "amount",
              COALESCE(r.name_ar, r.name_en)                  AS "repName",
              c.customer_number                               AS "customerNumber",
              COALESCE(c.name_ar, c.customer_name, c.name_en) AS "customerName"
         FROM collections col
         LEFT JOIN reps r ON r.id = col.rep_id
         LEFT JOIN customers c ON c.id = col.customer_id
        WHERE ${where.join(' AND ')}
        ORDER BY col.collected_at ASC
        LIMIT ${VOUCHER_SUMMARY_ROW_CAP}`,
      params,
    );

    return rows.map((r) => ({
      id: r.id as string,
      docType: 'COLLECTION',
      // Collection numbers are optional; fall back to the id so a row is never
      // blank in the number column.
      docNumber: r.docNumber ?? `#${String(r.id).slice(0, 8)}`,
      inDate: new Date(r.inDate as string),
      userCode: null,
      repName: r.repName ?? null,
      customerNumber: r.customerNumber ?? null,
      customerName: r.customerName ?? null,
      payment: String(r.method ?? '').toUpperCase(),
      subTotal: 0,
      totalTax: 0,
      tobaccoTax: 0,
      totalDiscount: 0,
      // collections.amount is FILS (integer minor units) while every voucher
      // column is JOD. Without this divide the same column would hold 41010
      // beside 0.387 and the report would read as nonsense.
      netTotal: Number(r.amount ?? 0) / 1000,
    }));
  }

  /**
   * Money collected in the same window, split by how it arrived.
   *
   * Bounced collections are excluded — a cheque that came back is not money.
   * Pending ones are INCLUDED: the rep is holding the cash, it simply is not
   * deposited yet, and leaving it out would make a settlement look short.
   */
  private async collectionsBreakdown(
    from: string,
    to: string,
    repId?: string,
  ): Promise<CollectionsBreakdown> {
    const params: unknown[] = [from, to];
    let repFilter = '';
    if (repId) {
      params.push(repId);
      repFilter = `AND rep_id = $${params.length}`;
    }
    const rows: Array<{ method: string; amount: string; n: number }> =
      await this.ds.query(
        `SELECT method, COALESCE(SUM(amount), 0) AS amount, COUNT(*)::int AS n
           FROM collections
          WHERE collected_at >= $1::date
            AND collected_at < ($2::date + 1)
            AND status <> 'bounced'
            ${repFilter}
          GROUP BY method`,
        params,
      );

    const out: CollectionsBreakdown = {
      cash: 0, cheque: 0, transfer: 0, other: 0, total: 0, count: 0,
    };
    for (const r of rows) {
      // FILS -> JOD, same reason as the row list: the footer must be in the
      // units the rest of the report is in.
      const amount = Number(r.amount ?? 0) / 1000;
      const key = String(r.method ?? '').toLowerCase();
      if (key === 'cash') out.cash += amount;
      else if (key === 'cheque') out.cheque += amount;
      else if (key === 'transfer') out.transfer += amount;
      else out.other += amount;
      out.total += amount;
      out.count += Number(r.n ?? 0);
    }
    return out;
  }
}


/**
 * Ceiling on rows returned by the voucher summary. The FOOTER is unaffected —
 * it is aggregated in SQL over the whole range — so a wide date range gives
 * correct totals with a truncated list rather than an out-of-memory error.
 */
const VOUCHER_SUMMARY_ROW_CAP = 5000;

/**
 * One line in the report — a voucher OR a collection.
 *
 * Both shapes share a row type so the screen can show one merged, sortable
 * table instead of two stacked ones: a supervisor reading a salesman's day
 * wants the sale and the money that came in against it next to each other, in
 * time order, not in separate panels they have to correlate by eye.
 *
 * A collection has no tax or discount, so those are 0 and `netTotal` carries the
 * amount. The FOOTER still keeps the two apart — see VoucherSummaryTotals.
 */
export interface VoucherSummaryRow {
  /** Row id, for opening the record's own page. */
  id: string;
  /** SALE / RETURN / ORDER / … for vouchers, or COLLECTION. */
  docType: string;
  /** Voucher number, or collection number when it has one. */
  docNumber: string;
  inDate: Date;
  userCode: string | null;
  repName: string | null;
  customerNumber: string | null;
  customerName: string | null;
  /** CASH / CARD / CREDIT for a voucher; the method (cash, cheque, transfer) for a collection. */
  payment: string;
  /** Before discount and before ANY tax: netTotal + totalDiscount - totalTax. */
  subTotal: number;
  /** All tax content — GST plus tobacco. */
  totalTax: number;
  /** The tobacco slice of totalTax, 0 where nothing tobacco was sold. */
  tobaccoTax: number;
  /** Voucher-level discount PLUS every per-item discount on the lines. */
  totalDiscount: number;
  netTotal: number;
}

/**
 * Voucher totals ONLY. Collections are reported separately and never added in:
 * a sale and the cash collected against it are the same money counted twice, so
 * one combined figure would overstate the day.
 */
export interface VoucherSummaryTotals {
  count: number;
  subTotal: number;
  totalTax: number;
  tobaccoTax: number;
  totalDiscount: number;
  netTotal: number;
}

/** Money actually collected in the same window, split by how it arrived. */
export interface CollectionsBreakdown {
  cash: number;
  cheque: number;
  transfer: number;
  other: number;
  total: number;
  count: number;
}

export interface VoucherSummaryReport {
  rows: VoucherSummaryRow[];
  totals: VoucherSummaryTotals;
  collections: CollectionsBreakdown;
}

/** Great-circle distance in metres. */
function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
