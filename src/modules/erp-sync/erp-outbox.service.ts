import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, Not, Repository } from 'typeorm';

import { VoucherHeader } from '../vouchers/entities/voucher-header.entity';
import { VoucherTransaction } from '../vouchers/entities/voucher-transaction.entity';
import { Payment } from '../vouchers/entities/payment.entity';
import { ItemUnit } from '../units/entities/item-unit.entity';
import { TobaccoTaxProfile } from '../items/entities/tobacco-tax-profile.entity';
import { ItemCart } from '../items/entities/item-cart.entity';
import { itemTaxPercent } from '../items/item-tax-rate';
import { Collection } from '../collections/entities/collection.entity';
import { Cheque } from '../collections/entities/cheque.entity';
import { chequeGaps, describeMissing, type ChequeGap } from '../collections/cheque-gaps';
import { Customer } from '../customers/entities/customer.entity';
import { ApprovalRequest } from '../approvals/entities/approval-request.entity';
import { User } from '../users/entities/user.entity';
import { erpCustomerBody } from './erp-customer-payload';
import { requeueOutboxLatestWithin } from './outbox-enqueue';
import { SalesmanSettlement } from '../reports/entities/salesman-settlement.entity';
import { StockRequest } from '../stock-requests/entities/stock-request.entity';
import { Rep } from '../reps/entities/rep.entity';
import { SettingsService } from '../settings/settings.service';
import { CashAccountsService } from '../cash-accounts/cash-accounts.service';
import { ErpHttpClient } from './erp-http.client';
import { enqueueOutboxWithin } from './outbox-enqueue';
import { ErpIdMap } from './entities/erp-id-map.entity';

import {
  ErpOutbox,
  ErpOutboxKind,
  ErpOutboxStatus,
} from './entities/erp-outbox.entity';

const ERP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isErpUuid = (v: string): boolean => ERP_UUID.test(v);

/** One row of the "not yet in the ERP" screen (`GET erp/outbox/inbox`). */
export interface ErpInboxItem {
  id: string;
  kind: ErpOutboxKind;
  ref: string;
  /** The number people know the document by — a collection's, not its uuid. */
  number: string | null;
  status: ErpOutboxStatus;
  attempts: number;
  error: string | null;
  /** What the ERP called it, once it took it. */
  resultRef: string | null;
  /** The rep's code: whose van it came from. */
  userCode: string | null;
  customerNumber: string | null;
  customerName: string | null;
  /** The document's own date — the sale or the collection, not the queueing. */
  documentDate: string | null;
  /** JOD major. Null for kinds that carry no amount (a customer, a request). */
  amount: number | null;
  createdAt: string;
  updatedAt: string;
  chequeGaps?: ChequeGap[];
}

/**
 * Attempts before a document the ERP REJECTED (a 4xx) is dead-lettered.
 *
 * Only a rejection spends them. An outage used to as well — a timeout, a refused
 * connection, a 502 while the ERP restarted — and six attempts on this backoff
 * are about 55 minutes. So an hour of ERP downtime dead-lettered every sale made
 * in it, and a dead letter is never retried: the goods had left the van in
 * cash-van and never left it in the ERP, the invoice never reached the customer's
 * account, and nothing said so except a row on the status page.
 */
const MAX_ATTEMPTS = 6;
/**
 * A voucher line's base quantity as the ERP should receive it: exact to the three
 * places both sides store (the ERP keeps quantities ×1000).
 *
 * It was `Math.round`ed to a whole piece, so 2.5 kg left the van in cash-van and
 * 3 kg left it in the ERP — a small drift on every weighed item, in both
 * directions, forever. The ERP's stock-adjustments accept decimals.
 */
export function exactQty(itemQty: string | number | null | undefined): number {
  return Math.round((Number(itemQty) || 0) * 1000) / 1000;
}

/** Backoff ceiling for a document waiting out an outage — it retries forever at this rate. */
const TRANSIENT_BACKOFF_CAP_MS = 3_600_000;
// Read from process.env, not ConfigService: @Interval() is evaluated when the
// class is defined, before DI exists. Validated in validation.schema.ts.
const DRAIN_INTERVAL_MS = parseInt(process.env.ERP_OUTBOX_DRAIN_MS ?? '30000', 10);
const BATCH = 20;
/** An ISO 3166-2 region code, as `customers.city_code` holds ("JO-AM"). */
const REGION_CODE = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;
/**
 * Customers per ERP `assign-salesmen` call. The ERP lists at most 50 refused
 * rows in its reply, so a batch no larger than that is one where every refusal
 * is named and lands on its own customer's row.
 */
const SALESMAN_BATCH = 50;
/** Salesman pushes sent per drain tick, in SALESMAN_BATCH-sized calls. */
const SALESMAN_PER_TICK = 500;
// How often to poll the ERP for the async JoFotara QR of already-pushed sales.
const QR_RECONCILE_INTERVAL_MS = parseInt(process.env.ERP_QR_RECONCILE_MS ?? '30000', 10);
/**
 * How recent a sale counts as "the rep may still be standing there", in minutes.
 *
 * Sales inside this window are asked about on every reconcile tick; older ones
 * share the rotating page. Generous on purpose — it costs nothing while few
 * sales are that new, and the point is that a sale at the counter is never
 * queued behind the backlog. See reconcileJofotaraQr.
 */
const QR_FRESH_WINDOW_MIN = 15;
/**
 * Gap between direct QR requests while a receipt is waiting (see awaitJofotaraQr).
 *
 * The ERP is itself waiting on the government, so asking it rapidly answers
 * nothing it did not answer the first time; this is paced to fit two or three
 * attempts into the few seconds the handset holds the receipt.
 */
const QR_DIRECT_RETRY_MS = 1200;
// A 429 is transient (the ERP per-key window resets in 60s), so we reschedule past
// the window WITHOUT consuming a dead-letter attempt — rate limiting must never
// permanently fail a document.
const RATE_LIMIT_BACKOFF_MS = 65_000;

// CashVan payment_type → ERP sales-invoice paymentMethod. CREDIT has no method
// (an on-account sale). Cheques are treated as PAID immediately (mapped to CHECK).
const ERP_PAYMENT_METHOD: Record<string, string> = {
  CASH: 'CASH',
  CHEQUE: 'CHECK',
  CARD: 'CARD',
  TRANSFER: 'BANK_TRANSFER',
};

/**
 * A payload that can NEVER be built, however many times we retry — an order with
 * no customer, a return with no source sale.
 *
 * Distinct from returning null (which means "not yet — the prerequisite may
 * still arrive"), because the two need opposite handling: one should dead-letter
 * on the first look, the other should back off and try again. Conflating them is
 * what made ORD-101000002 burn six attempts on a condition that could not change.
 */
export class TerminalPayloadError extends Error {}

/** One ERP call a queued document maps to. */
export interface OutboxCall {
  path: string;
  body: Record<string, unknown>;
  idem?: string;
  method?: 'PATCH';
  /** Sent as multipart/form-data instead of JSON (an attachment); `body` is then unused. */
  multipart?: {
    fields: Record<string, string>;
    file: { buffer: Buffer; filename: string; contentType: string };
  };
}

/**
 * How a kind owned by ANOTHER module is pushed.
 *
 * Exists so a feature module (deliveries) can queue documents through this
 * drain — same retries, backoff, dead letters and Retry button — without
 * erp-sync importing it, which would be a circular module dependency. The
 * module registers its handler on init.
 */
export interface OutboxKindHandler {
  /**
   * The call(s) for this row. null = a prerequisite has not synced yet (retried,
   * no attempt spent); throw TerminalPayloadError when it can never be built.
   */
  build(row: ErpOutbox): Promise<OutboxCall[] | null>;
  /** True when the ERP's refusal can never succeed on a retry — dead-letter at once. */
  isTerminal?(status: number, body: unknown): boolean;
  /** After the ERP accepted the row. Errors here are logged, never un-post it. */
  onPosted?(row: ErpOutbox, reply: unknown): Promise<void>;
  /** After a terminal refusal (isTerminal) dead-lettered the row. */
  onTerminal?(row: ErpOutbox, status: number, body: unknown): Promise<void>;
}

/**
 * A tax-inclusive price rebuilt from the tax-free one cash-van stored for an
 * exempt customer (stored = quoted ÷ (1 + rate), to 3 decimals). JOD major.
 */
export function quotedPrice(storedPrice: number, ratePct: number): number {
  if (ratePct <= 0 || storedPrice <= 0) return storedPrice;
  return Math.round(storedPrice * (1 + ratePct / 100) * 1000) / 1000;
}

@Injectable()
export class ErpOutboxService {
  private readonly logger = new Logger(ErpOutboxService.name);
  private draining = false;
  private reconcilingQr = false;
  /**
   * Vouchers being pushed by [pushPostedVoucher] right now, so a replayed event
   * does not send the same document twice. The ERP dedups on `externalId`
   * anyway, so this saves a round trip rather than preventing a double post.
   */
  private readonly pushingNow = new Set<string>();
  /**
   * Where the QR poll resumes: each tick takes the NEXT page of candidates, and
   * wraps to the start after the last. Without it every tick re-read the same
   * newest twenty — see reconcileJofotaraQr.
   */
  private qrOffset = 0;
  /** Kinds pushed on behalf of other modules — see OutboxKindHandler. */
  private readonly handlers = new Map<ErpOutboxKind, OutboxKindHandler>();

  constructor(
    private readonly erp: ErpHttpClient,
    private readonly settings: SettingsService,
    private readonly cashAccounts: CashAccountsService,
    @InjectRepository(ErpOutbox) private readonly outbox: Repository<ErpOutbox>,
    @InjectRepository(ErpIdMap) private readonly idmap: Repository<ErpIdMap>,
    @InjectRepository(VoucherHeader) private readonly headers: Repository<VoucherHeader>,
    @InjectRepository(VoucherTransaction) private readonly lines: Repository<VoucherTransaction>,
    @InjectRepository(TobaccoTaxProfile) private readonly tobaccoProfiles: Repository<TobaccoTaxProfile>,
    @InjectRepository(Collection) private readonly collections: Repository<Collection>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(SalesmanSettlement) private readonly salesmanSettlements: Repository<SalesmanSettlement>,
    @InjectRepository(Payment) private readonly payments: Repository<Payment>,
    @InjectRepository(ItemUnit) private readonly itemUnits: Repository<ItemUnit>,
    @InjectRepository(StockRequest) private readonly stockRequests: Repository<StockRequest>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    @InjectRepository(Cheque) private readonly cheques: Repository<Cheque>,
    @InjectRepository(ItemCart) private readonly itemCarts: Repository<ItemCart>,
    // An over-limit sale carries the approval that authorised it; see
    // creditOverrideFor. Users is read only to turn the reviewer's id into a
    // name the ERP's audit trail can be read by.
    @InjectRepository(ApprovalRequest) private readonly approvals: Repository<ApprovalRequest>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /**
   * Queue a document for the ERP, best-effort.
   *
   * For callers that are NOT inside a document's transaction — a customer
   * edited on the dashboard, a warehouse pushed on rep creation, an approved
   * stock request. Swallowing the failure is right *here*: there is no
   * transaction to roll back, and the sweep (`ErpOutboxSweepService`) or a later
   * re-enqueue will catch what is missed.
   *
   * It is emphatically NOT right for a voucher. A sale whose enqueue is
   * swallowed is a sale the ERP never hears about, and that is what
   * `enqueueOutboxWithin` exists to prevent: same statement, inside the
   * caller's transaction, allowed to throw.
   */
  async enqueue(kind: ErpOutboxKind, ref: string): Promise<void> {
    try {
      await enqueueOutboxWithin(this.outbox.manager, kind, ref);
    } catch (e) {
      this.logger.warn(`enqueue ${kind} ${ref} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  async requeueLatest(kind: ErpOutboxKind, ref: string): Promise<void> {
    try {
      await requeueOutboxLatestWithin(this.outbox.manager, kind, ref);
    } catch (e) {
      this.logger.warn(`requeue ${kind} ${ref} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Let another module own how one outbox kind is built and answered. */
  registerHandler(kind: ErpOutboxKind, handler: OutboxKindHandler): void {
    this.handlers.set(kind, handler);
  }

  /** The queued push for one document, if it has ever been queued. */
  findFor(kind: ErpOutboxKind, ref: string): Promise<ErpOutbox | null> {
    return this.outbox.findOne({ where: { kind, ref } });
  }

  /**
   * The queue, with each unposted receipt that is waiting on cheque details
   * flagged as such.
   *
   * The flag is what lets the dashboard offer "Complete cheque" on the row
   * instead of Retry. Retrying one of these can only fail the same way — the
   * date is on a piece of paper in the office, not anywhere a retry can reach —
   * and a Retry button on it teaches people that the queue is broken.
   *
   * `collectionNumber` because `ref` is the collection's UUID, and nobody in
   * the office knows a collection by that.
   */
  async list(status?: ErpOutboxStatus): Promise<
    Array<ErpOutbox & { collectionNumber?: string | null; chequeGaps?: ChequeGap[] }>
  > {
    const rows = await this.outbox.find({
      where: status ? { status } : {},
      order: { createdAt: 'DESC' },
      take: 200,
    });
    const paymentIds = rows
      .filter((r) => r.kind === 'PAYMENT' && r.status !== 'posted')
      .map((r) => r.ref);
    if (!paymentIds.length) return rows;

    const [cols, cheques] = await Promise.all([
      this.collections.find({
        where: { id: In(paymentIds) },
        select: { id: true, collectionNumber: true, method: true },
      }),
      this.cheques.find({
        where: { collectionId: In(paymentIds) },
        select: { id: true, collectionId: true, chequeNumber: true, dueDate: true },
      }),
    ]);
    const colById = new Map(cols.map((c) => [c.id, c]));
    const chequesBy = new Map<string, Cheque[]>();
    for (const ch of cheques) {
      chequesBy.set(ch.collectionId, [...(chequesBy.get(ch.collectionId) ?? []), ch]);
    }
    return rows.map((r) => {
      const col = r.kind === 'PAYMENT' ? colById.get(r.ref) : undefined;
      if (!col) return r;
      const gaps = col.method === 'cheque' ? chequeGaps(chequesBy.get(col.id) ?? []) : [];
      return Object.assign(r, {
        collectionNumber: col.collectionNumber ?? null,
        ...(gaps.length ? { chequeGaps: gaps } : {}),
      });
    });
  }

  /**
   * What has not reached the ERP yet, for the office screen beside the sync
   * inbox — same response shape (`items`, `total`, `pending`, `failed`), so it
   * reads the same way.
   *
   * WHY NOT `list()`: that is the admin monitor on the export page. It returns a
   * document's number and its error and nothing else, caps at 200 with no
   * counts, and the office cannot act on "INV-7000293 failed" without knowing
   * whose van it came from, which customer, and when. Those come from the
   * document itself, joined here in one query rather than one lookup per row:
   *
   *  - most kinds carry a voucher number as `ref` → voucher_headers
   *  - PAYMENT carries the collection's uuid → collections, and its rep
   *  - CUSTOMER / CUSTOMER_AREA / CUSTOMER_SALESMAN carry a customer number
   *
   * Counts are whole-table, like the sync inbox's, so the cards stay true when
   * the backlog is longer than a page. `total` is the current tab's.
   */
  async inbox(q: { status?: 'pending' | 'failed' | 'posted'; offset?: number; limit?: number }): Promise<{
    items: ErpInboxItem[];
    total: number;
    pending: number;
    failed: number;
  }> {
    const groups: Record<'pending' | 'failed' | 'posted', ErpOutboxStatus[]> = {
      pending: ['pending'],
      failed: ['failed', 'dead_letter'],
      posted: ['posted'],
    };
    const statuses = q.status ? groups[q.status] : (['pending', 'failed', 'dead_letter', 'posted'] as ErpOutboxStatus[]);
    const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const offset = Math.max(q.offset ?? 0, 0);

    const em = this.outbox.manager;
    const raw: Array<Record<string, unknown>> = await em.query(
      `SELECT o.id, o.kind, o.ref, o.status, o.attempts, o.error, o.result_ref,
              o.created_at, o.updated_at,
              COALESCE(vh.user_code, r.code)                         AS user_code,
              COALESCE(col.collection_number, vh.voucher_number)     AS number,
              COALESCE(cv.name_ar, cv.customer_name,
                       cc.name_ar, cc.customer_name,
                       ck.name_ar, ck.customer_name)                 AS customer_name,
              COALESCE(vh.customer_number, cc.customer_number, ck.customer_number) AS customer_number,
              COALESCE(vh.in_date, col.collected_at)                 AS document_date,
              CASE WHEN col.id IS NOT NULL THEN col.amount / 1000.0
                   ELSE vh.net_total::numeric END                    AS amount
         FROM erp_outbox o
         LEFT JOIN voucher_headers vh ON vh.voucher_number = o.ref
         LEFT JOIN collections col    ON o.kind = 'PAYMENT' AND col.id::text = o.ref
         LEFT JOIN reps r             ON r.id = col.rep_id
         LEFT JOIN customers cv       ON cv.customer_number = vh.customer_number
         LEFT JOIN customers cc       ON cc.id = col.customer_id
         LEFT JOIN customers ck       ON o.kind IN ('CUSTOMER', 'CUSTOMER_AREA', 'CUSTOMER_SALESMAN')
                                     AND ck.customer_number = o.ref
        WHERE o.status = ANY($1)
        ORDER BY o.created_at DESC
        LIMIT $2 OFFSET $3`,
      [statuses, limit, offset],
    );

    const [counts]: Array<{ total: string; pending: string; failed: string }> = await em.query(
      `SELECT count(*) FILTER (WHERE status = ANY($1))                    AS total,
              count(*) FILTER (WHERE status = 'pending')                  AS pending,
              count(*) FILTER (WHERE status IN ('failed', 'dead_letter')) AS failed
         FROM erp_outbox`,
      [statuses],
    );

    // A receipt waiting on cheque details is offered "Complete cheque", not
    // Retry — see list() for why a Retry there only teaches people the queue
    // is broken.
    const paymentIds = raw
      .filter((r) => r.kind === 'PAYMENT' && r.status !== 'posted')
      .map((r) => String(r.ref));
    const gapsBy = new Map<string, ChequeGap[]>();
    if (paymentIds.length) {
      const [cols, cheques] = await Promise.all([
        this.collections.find({ where: { id: In(paymentIds) }, select: { id: true, method: true } }),
        this.cheques.find({
          where: { collectionId: In(paymentIds) },
          select: { id: true, collectionId: true, chequeNumber: true, dueDate: true },
        }),
      ]);
      for (const col of cols) {
        if (col.method !== 'cheque') continue;
        const gaps = chequeGaps(cheques.filter((ch) => ch.collectionId === col.id));
        if (gaps.length) gapsBy.set(col.id, gaps);
      }
    }

    const items: ErpInboxItem[] = raw.map((r) => ({
      id: String(r.id),
      kind: r.kind as ErpOutboxKind,
      ref: String(r.ref),
      number: (r.number as string | null) ?? null,
      status: r.status as ErpOutboxStatus,
      attempts: Number(r.attempts) || 0,
      error: (r.error as string | null) ?? null,
      resultRef: (r.result_ref as string | null) ?? null,
      userCode: (r.user_code as string | null) ?? null,
      customerNumber: (r.customer_number as string | null) ?? null,
      customerName: (r.customer_name as string | null) ?? null,
      documentDate: r.document_date ? new Date(r.document_date as string).toISOString() : null,
      amount: r.amount != null ? Number(r.amount) : null,
      createdAt: new Date(r.created_at as string).toISOString(),
      updatedAt: new Date(r.updated_at as string).toISOString(),
      ...(gapsBy.has(String(r.ref)) ? { chequeGaps: gapsBy.get(String(r.ref)) } : {}),
    }));

    return {
      items,
      total: Number(counts?.total ?? 0),
      pending: Number(counts?.pending ?? 0),
      failed: Number(counts?.failed ?? 0),
    };
  }

  /**
   * Put every dead letter back in the queue.
   *
   * For the documents an outage killed before transient failures stopped
   * counting: each is a sale, return or transfer the ERP has never seen. Re-queued
   * rather than pushed inline, so the drain sends them at its own pace. Replaying
   * one is safe — every push carries its externalId and Idempotency-Key, and the
   * ERP answers a document it already holds with DUPLICATE_EXTERNAL_ID, which is
   * treated as sent. One the ERP genuinely refuses dead-letters again after
   * MAX_ATTEMPTS, with its reason.
   */
  async retryDeadLetters(): Promise<{ requeued: number }> {
    const res = await this.outbox
      .createQueryBuilder()
      .update(ErpOutbox)
      .set({ status: 'pending', attempts: 0, nextAttemptAt: () => 'now()' })
      .where('status = :s', { s: 'dead_letter' })
      .execute();
    const requeued = res.affected ?? 0;
    if (requeued > 0) this.logger.warn(`re-queued ${requeued} dead-letter outbox row(s)`);
    return { requeued };
  }

  async retry(id: string): Promise<ErpOutbox> {
    const row = await this.outbox.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`Outbox item ${id} not found`);
    if (row.status === 'posted') return row;
    row.status = 'pending';
    row.nextAttemptAt = new Date();
    await this.outbox.save(row);
    await this.pushOne(row);
    return this.outbox.findOneByOrFail({ id });
  }

  /**
   * Drain due rows on the ERP_OUTBOX_DRAIN_MS interval.
   *
   * When the ERP connection is incomplete this used to return silently, so a
   * queue full of `pending` vouchers looked identical to an empty one: nothing
   * reached the ERP and nothing said why. It now names the missing piece — but
   * only when rows are actually waiting, so a site with ERP switched off on
   * purpose doesn't spam its log every interval.
   */
  @Interval(DRAIN_INTERVAL_MS)
  async drain(): Promise<void> {
    if (this.draining) return;
    // Keep the error. getErpConfig() THROWS when the stored API key can't be
    // decrypted — which is what happens if JWT_SECRET or the KMS key changes
    // between deploys. Swallowing it into `null` made that indistinguishable
    // from "ERP is switched off", so a redeploy could silently stall every
    // voucher in the queue and point the operator at the wrong setting.
    let cfg: Awaited<ReturnType<SettingsService['getErpConfig']>> | null = null;
    let cfgError: string | null = null;
    try {
      cfg = await this.settings.getErpConfig();
    } catch (e) {
      cfgError = e instanceof Error ? e.message : String(e);
    }
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) {
      const waiting = await this.outbox.count({ where: { status: 'pending' } }).catch(() => 0);
      if (waiting > 0) {
        const missing = cfgError
          ? `the ERP settings could not be read (${cfgError}). If the API key ` +
            'cannot be decrypted, re-enter it in Settings → ERP — a changed ' +
            'JWT_SECRET or KMS key invalidates the stored value'
          : !cfg?.enabled
            ? 'ERP sync is switched OFF in Settings'
            : !cfg.baseUrl
              ? 'ERP base URL is not set'
              : 'ERP API key is not set';
        this.logger.warn(
          `${waiting} voucher(s) stuck in the outbox: ${missing}. ` +
            'They will push automatically once the ERP connection is complete.',
        );
      }
      return;
    }
    this.draining = true;
    try {
      // Salesman changes are drained apart and in bulk: an area handing its
      // shops to another salesman queues hundreds of them at once, and taking
      // those twenty at a time would hold every sale behind them for minutes.
      const due = await this.outbox.find({
        where: {
          status: 'pending',
          kind: Not('CUSTOMER_SALESMAN'),
          nextAttemptAt: LessThanOrEqual(new Date()),
        },
        order: { createdAt: 'ASC' },
        take: BATCH,
      });
      for (const row of due) await this.pushOne(row);
      const salesmen = await this.outbox.find({
        where: {
          status: 'pending',
          kind: 'CUSTOMER_SALESMAN',
          nextAttemptAt: LessThanOrEqual(new Date()),
        },
        order: { createdAt: 'ASC' },
        take: SALESMAN_PER_TICK,
      });
      if (salesmen.length) await this.pushSalesmen(salesmen);
    } finally {
      this.draining = false;
    }
  }

  /**
   * Push a just-posted voucher NOW, instead of waiting for the next drain tick.
   *
   * Why this exists: the van app holds the receipt for up to 8 seconds waiting
   * for the sale's JoFotara QR (see migration JofotaraAutoSubmit). The QR cannot
   * exist until the sale reaches the ERP and the ERP files it, and on the
   * interval alone the sale sat in the queue for up to ERP_OUTBOX_DRAIN_MS
   * before it was even sent. So the rep's 8 seconds expired before the first
   * hop had happened, every sale printed without a QR, and the QR then turned up
   * minutes later — which is the delay the field reported.
   *
   * This is ONLY a latency hint. It is emphatically NOT where the document is
   * recorded: the outbox row was written inside the voucher's own transaction
   * (`enqueueOutboxWithin`), and `ErpOutboxSweepService` is the backstop. So a
   * lost event, a thrown listener or a redeploy mid-flight costs this sale a
   * fast QR and nothing else — the drain picks it up on the next tick exactly as
   * before. That distinction is the whole reason the old `onVoucherPosted`
   * listener was removed (see erp-sync.service.ts): it was doing the ENQUEUE
   * after the commit, so losing it lost the sale. Doing the PUSH here is safe in
   * a way doing the enqueue here was not.
   */
  @OnEvent('erp.voucher.posted')
  async pushPostedVoucher(payload: { voucherNumber?: string }): Promise<void> {
    const ref = payload?.voucherNumber;
    if (!ref) return;
    await this.pushRefNow(ref);
  }

  /**
   * Push one document's due rows now rather than on the next drain tick — a
   * latency hint only, exactly as pushPostedVoucher describes. Any module that
   * enqueued a row inside its own transaction may call it after the commit.
   */
  async pushRefNow(ref: string): Promise<void> {
    if (!ref || this.pushingNow.has(ref)) return;
    // Claimed BEFORE the first await, or the guard is no guard: two events for
    // one voucher would both read `has(ref) === false`, both wait on the config
    // read, and both push. The ERP dedups on externalId so that cost a wasted
    // round trip rather than a double invoice, but a check that does not hold
    // under the concurrency it exists for is worse than none.
    this.pushingNow.add(ref);
    try {
      // Same gate as the drain: with no ERP connection there is nothing to push,
      // and the drain already does the explaining about why rows are waiting.
      let cfg: Awaited<ReturnType<SettingsService['getErpConfig']>> | null = null;
      try {
        cfg = await this.settings.getErpConfig();
      } catch {
        return;
      }
      if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;

      // Only this voucher's own rows, and only ones actually due. A document the
      // drain is already carrying, or one backing off after a failure, is left
      // alone — jumping the backoff here would turn one ERP outage into a tight
      // retry loop for every sale posted during it.
      const due = await this.outbox.find({
        where: {
          ref,
          status: 'pending',
          nextAttemptAt: LessThanOrEqual(new Date()),
        },
        order: { createdAt: 'ASC' },
      });
      for (const row of due) await this.pushOne(row);
    } catch (e) {
      // An event listener that throws takes nothing with it but this optimisation.
      this.logger.warn(
        `immediate ERP push for ${ref} failed, leaving it to the drain: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    } finally {
      this.pushingNow.delete(ref);
    }
  }

  /**
   * Fill in each posted SALE voucher's JoFotara QR from the ERP.
   *
   * The government returns the QR only after the ERP submits the invoice, so it
   * arrives AFTER the sale was already pushed. This polls the ERP by invoice
   * number for posted sales that still lack a QR and are not in a terminal
   * JoFotara state, and mirrors the QR + status onto the voucher. The dashboard
   * and the mobile receipt read them from the voucher.
   */
  @Interval(QR_RECONCILE_INTERVAL_MS)
  async reconcileJofotaraQr(): Promise<void> {
    if (this.reconcilingQr) return;
    let cfg: Awaited<ReturnType<SettingsService['getErpConfig']>> | null = null;
    try {
      cfg = await this.settings.getErpConfig();
    } catch {
      return;
    }
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;

    this.reconcilingQr = true;
    try {
      // Posted sales that still have no QR, are not in a terminal JoFotara state
      // (REJECTED/ERROR never produce one), and HAVE an ERP invoice to ask about.
      //
      // The id-map is joined here, not checked per row afterwards. The old query
      // took the twenty newest candidates first and skipped the unmapped ones
      // inside the loop — and the unmapped are exactly the sales that can never
      // get a QR: ERP movement mirrors (ERP-MV-…, kind SALE) and sales not pushed
      // yet. They held the twenty slots forever, so an invoice further down was
      // never asked about: exported in the ERP, "pending" on the dashboard.
      //
      // Read in TWO passes, newest first, because rotating alone starved exactly
      // the sale that matters. A rotating page means a given voucher is looked at
      // once every ceil(N/BATCH) ticks, so with a few hundred QR-less sales — and
      // that set only grows, since a sale the ERP never files stays in it forever
      // — a rep standing at the counter waited minutes for a QR that was ready in
      // seconds. Fresh sales are therefore read on EVERY tick, and the rotation
      // is left to do what it is good for: working through the old backlog so a
      // late QR still lands eventually.
      //
      // The two passes share one per-tick budget, so this asks the ERP no more
      // questions per tick than the single query did. The fresh pass is capped at
      // HALF of it rather than taking what it likes: a company with auto-submit
      // off accumulates QR-less sales that never leave the window until they age
      // out of it, and an uncapped fresh pass would let those fill every slot and
      // stall the backlog completely — swapping one starvation for another.
      const fresh = await this.qrCandidates(
        `AND h.in_date >= now() - make_interval(mins => ${QR_FRESH_WINDOW_MIN})
         ORDER BY h.in_date DESC, h.id
         LIMIT ${Math.floor(BATCH / 2)}`,
      );
      const room = BATCH - fresh.length;
      const backlog = room > 0
        ? await this.qrCandidates(
            `AND h.in_date < now() - make_interval(mins => ${QR_FRESH_WINDOW_MIN})
             ORDER BY h.in_date DESC, h.id
             OFFSET ${this.qrOffset} LIMIT ${room}`,
          )
        : [];
      // Only the backlog rotates, and only by what was actually read, so a tick
      // mostly filled by fresh sales does not skip past the old ones unseen.
      if (room > 0) {
        this.qrOffset = backlog.length < room ? 0 : this.qrOffset + room;
      }
      const candidates = [...fresh, ...backlog];

      for (const h of candidates) {
        try {
          await this.askErpForQr(h.voucher_number, h.invoice_number, {
            id: h.id,
            status: h.jofotara_status,
            qrCode: h.jofotara_qr_code,
          });
        } catch (e) {
          this.logger.warn(
            `JoFotara QR reconcile failed for voucher ${h.voucher_number} (invoice ${h.invoice_number}): ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      }
    } finally {
      this.reconcilingQr = false;
    }
  }

  /**
   * Ask the ERP for ONE invoice's JoFotara state and mirror it onto the voucher.
   *
   * Shared by the background poll and the direct request the sync intake makes
   * the moment a sale is saved, so the two cannot disagree about how an invoice
   * is matched — and that matching is the whole subtlety here. The ERP matches
   * `number` as a SUBSTRING (ilike %n%), so the page can hold other invoices
   * whose number merely CONTAINS this one. Only an exact match is this invoice:
   * an earlier fallback to the first row of the page copied a different
   * invoice's QR onto the voucher whenever the exact one was not on it.
   *
   * Returns what the ERP said, or null when it has nothing for this invoice yet.
   */
  private async askErpForQr(
    voucherNumber: string,
    invoiceNumber: string,
    known: { id?: string; status: string | null; qrCode: string | null },
  ): Promise<{ qrCode: string | null; status: string | null } | null> {
    const res = await this.erp.list<{
      invoiceNumber: string;
      jofotaraStatus?: string | null;
      jofotaraQrCode?: string | null;
    }>('sales-invoices', { number: invoiceNumber, pageSize: 50 });
    const row = res.data.find((r) => r.invoiceNumber === invoiceNumber);
    if (!row) return null;

    const patch: { jofotaraStatus?: string; jofotaraQrCode?: string } = {};
    if (row.jofotaraStatus && row.jofotaraStatus !== known.status) {
      patch.jofotaraStatus = row.jofotaraStatus;
    }
    if (row.jofotaraQrCode && row.jofotaraQrCode !== known.qrCode) {
      patch.jofotaraQrCode = row.jofotaraQrCode;
    }
    if (Object.keys(patch).length > 0) {
      await this.headers.update(known.id ? { id: known.id } : { voucherNumber }, patch);
    }
    return {
      qrCode: row.jofotaraQrCode ?? known.qrCode,
      status: row.jofotaraStatus ?? known.status,
    };
  }

  /**
   * Get a just-saved sale's JoFotara QR now, for the receipt about to print.
   *
   * Called straight after the sync intake saves the voucher. It does, in order,
   * exactly what the rep is waiting on and nothing else:
   *
   *   1. push the sale to the ERP, if that has not already happened — the QR
   *      cannot exist before the ERP has the invoice;
   *   2. read what the push reply left on the voucher (often the QR itself);
   *   3. failing that, ask the ERP about THIS invoice directly, and keep asking
   *      until `deadlineMs` runs out.
   *
   * Step 3 is the point of the method. The background poll gets to a given
   * voucher once per rotation, which is minutes on a busy database; asking about
   * one invoice by number is one request and answers immediately.
   *
   * Bounded, and gives up quietly. A QR that has not been issued yet is a normal
   * answer, not a failure: the ERP files with the government asynchronously, so
   * past the deadline the right thing is to let the receipt print without one
   * and leave the poll to fill it in. The sale is already saved either way —
   * nothing here can affect whether it exists.
   *
   * A RETURN takes steps 1 and 2 only. The ERP files its credit note while
   * answering the push and puts the QR in that reply (captureJofotaraFromReply
   * stores it); it has no endpoint to ask about a credit note afterwards, so
   * there is no step 3 to take. What is left is to re-read the voucher until the
   * deadline, for the case where the event listener's push was already in
   * flight and its reply lands while this waits.
   */
  async awaitJofotaraQr(
    voucherNumber: string,
    deadlineMs: number,
  ): Promise<{ qrCode: string | null; status: string | null }> {
    const until = Date.now() + Math.max(0, deadlineMs);
    const stored = async () => {
      const row = await this.headers.findOne({
        where: { voucherNumber },
        select: {
          voucherNumber: true,
          transKind: true,
          jofotaraQrCode: true,
          jofotaraStatus: true,
        },
      });
      return {
        transKind: row?.transKind ?? null,
        qrCode: row?.jofotaraQrCode ?? null,
        status: row?.jofotaraStatus ?? null,
      };
    };
    const pause = async (): Promise<boolean> => {
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise((r) => setTimeout(r, Math.min(QR_DIRECT_RETRY_MS, left)));
      return true;
    };

    try {
      // The event listener normally has this in flight already; awaiting it here
      // makes the order deterministic for the request that is waiting on it.
      await this.pushPostedVoucher({ voucherNumber });

      const first = await stored();
      let have = { qrCode: first.qrCode, status: first.status };
      if (have.qrCode) return have;

      if (first.transKind === 'RETURN') {
        while (await pause()) {
          const again = await stored();
          have = { qrCode: again.qrCode, status: again.status };
          if (have.qrCode) return have;
        }
        return have;
      }

      let cfg: Awaited<ReturnType<SettingsService['getErpConfig']>> | null = null;
      try {
        cfg = await this.settings.getErpConfig();
      } catch {
        return have;
      }
      if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return have;

      for (let attempt = 0; Date.now() < until; attempt++) {
        // Re-read the mapping each time: on the first pass around, the push may
        // only just have created the invoice this needs the number of.
        const map = await this.idmap.findOne({
          where: { entity: 'voucher', erpId: voucherNumber },
        });
        const invoiceNumber = map?.erpCode;
        if (invoiceNumber) {
          const said = await this.askErpForQr(voucherNumber, invoiceNumber, {
            status: have.status,
            qrCode: have.qrCode,
          });
          if (said?.qrCode) return said;
          if (said?.status) have = { ...have, status: said.status };
        }
        // Spaced out, not spun: the ERP is waiting on the government, and asking
        // it ten times a second answers nothing it did not answer the first time.
        if (!(await pause())) break;
      }
      return have;
    } catch (e) {
      this.logger.warn(
        `direct JoFotara QR request for voucher ${voucherNumber} failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return stored()
        .then((r) => ({ qrCode: r.qrCode, status: r.status }))
        .catch(() => ({ qrCode: null, status: null }));
    }
  }

  private async pushOne(row: ErpOutbox): Promise<void> {
    if (row.kind === 'CUSTOMER_SALESMAN') return this.pushSalesmen([row]);
    try {
      let calls;
      try {
        calls = await this.buildCalls(row);
      } catch (e) {
        // Terminal on the FIRST look: no number of retries invents a customer.
        if (e instanceof TerminalPayloadError) return this.failTerminal(row, e.message);
        throw e;
      }
      if (!calls || calls.length === 0) {
        // Still the "not yet" case — a prerequisite that may arrive on a later
        // sync. Waiting for it is not a failure of the document, so it never
        // runs the document out of attempts.
        return this.fail(row, 'waiting on a prerequisite that has not synced yet', {
          transient: true,
        });
      }
      // A document may map to >1 call; each carries its own externalId, so a
      // retry replays them idempotently. (Most kinds are a single call.)
      let lastData: unknown = null;
      for (const c of calls) {
        const res = c.multipart
          ? await this.erp.postMultipart(c.path, c.multipart, c.idem ?? row.ref)
          : c.method === 'PATCH'
            ? await this.erp.patchResult(c.path, c.body)
            : await this.erp.post(c.path, c.body, c.idem ?? row.ref);
        if (!res.ok) {
          // Rate limited: back off past the window and retry, no attempt spent.
          if (res.status === 429) return this.softRetry(row, res.error ?? 'RATE_LIMITED');
          const handler = this.handlers?.get(row.kind);
          if (handler?.isTerminal?.(res.status, res.data)) {
            await this.failTerminal(row, res.error ?? `HTTP ${res.status}`);
            await handler.onTerminal?.(row, res.status, res.data).catch((e: unknown) =>
              this.logger.warn(
                `outbox ${row.kind} ${row.ref} terminal hook failed: ${
                  e instanceof Error ? e.message : String(e)
                }`,
              ),
            );
            return;
          }
          // A 5xx or a 408 is the ERP unwell, not the document wrong.
          return this.fail(row, res.error ?? 'ERP rejected the document', {
            transient: res.status >= 500 || res.status === 408,
          });
        }
        lastData = res.data;
      }
      if (await this.requeuedSinceRead(row)) return;
      row.status = 'posted';
      row.error = null;
      row.resultRef = this.extractResultRef(lastData);

      // The ERP posts the GL entry in a savepoint: a missing posting rule skips
      // the journal but still returns 201, so a misconfigured org would other-
      // wise produce sales that look synced here and are invisible in the GL.
      const posting = this.extractPostingInfo(lastData);
      row.journalId = posting.journalId;
      row.paymentSkipped = posting.paymentSkipped;
      await this.outbox.save(row);
      this.warnOnPostingGap(row);
      // A customer only becomes ERP-mapped once it actually exists there. Writing
      // the map on enqueue would make an unexported customer look synced and stop
      // it ever being retried.
      if (row.kind === 'CUSTOMER') {
        // Find-then-update, not create+save: a blind insert added a SECOND map
        // row on every retry, and the customer sync then resolves an ambiguous
        // identity for the same code.
        //
        // The map holds the ERP's customer UUID - an order sends it as
        // customerId. It used to fall back to the customer CODE, which the ERP
        // rejects ("customerId: Invalid UUID"). No UUID in the reply: write
        // nothing and let the customer pull map it by code.
        const erpCustomerId = this.extractErpUuid(lastData);
        if (erpCustomerId) {
          const existing = await this.idmap.findOne({
            where: { entity: 'customer', localId: row.ref },
          });
          const map =
            existing ?? this.idmap.create({ entity: 'customer', localId: row.ref });
          map.erpId = erpCustomerId;
          map.erpCode = row.ref;
          await this.idmap.save(map);
        }
      }
      const posted = this.handlers?.get(row.kind);
      if (posted?.onPosted) {
        await posted.onPosted(row, lastData).catch((e: unknown) =>
          this.logger.warn(
            `outbox ${row.kind} ${row.ref} posted hook failed: ${
              e instanceof Error ? e.message : String(e)
            }`,
          ),
        );
      }
      if (row.kind === 'SALE_INVOICE' || row.kind === 'SALES_RETURN') {
        // The reply often already carries the QR. Taking it here is what makes
        // the rep's 8-second wait winnable: the alternative is reconcileJofotaraQr
        // discovering, a tick or several later, a value we were handed and threw
        // away. Harmless when the ERP does not send one — the poll still covers it.
        //
        // For a RETURN this is the ONLY way its QR arrives: the ERP files the
        // credit note while answering this push and has no endpoint to ask
        // about it afterwards, so a QR not taken here is never seen.
        await this.captureJofotaraFromReply(row.ref, lastData);
      }
      if (row.kind === 'SALE_INVOICE' && row.resultRef) {
        await this.mapVoucher(row.ref, row.resultRef);
        // A partially-paid sale posts as CREDIT; settle its paid portion with a
        // companion receipt allocated to the just-created invoice (Phase 2). Only
        // enqueued now — after the invoice exists + is id-mapped — so the receipt
        // can reference the ERP invoice number. enqueue() dedups on (kind, ref).
        if (await this.splitPaidPortion(row.ref)) {
          await this.enqueue('SALE_SPLIT_RECEIPT', row.ref);
        }
      }
    } catch (e) {
      // Thrown, not answered: a timeout, a refused or reset connection, DNS. The
      // ERP never said anything about this document.
      await this.fail(row, e instanceof Error ? e.message : String(e), { transient: true });
    }
  }

  /**
   * Resolve a queued document to the call(s) needed to mirror it, using the
   * direct-ERP shape (two stock-adjustments for a transfer, receipt for a payment).
   */
  private async buildCalls(
    row: ErpOutbox,
  ): Promise<OutboxCall[] | null> {
    const handler = this.handlers?.get(row.kind);
    if (handler) return handler.build(row);
    if (row.kind === 'CUSTOMER_AREA') {
      const call = await this.buildCustomerArea(row.ref);
      return call ? [call] : null;
    }
    // A TRANSFER becomes TWO immediate stock-adjustments (OUT source + IN dest)
    // so ERP stock moves RIGHT AWAY — the ERP `stock-transfers` document instead
    // sits PENDING_DISPATCH and doesn't touch stock until dispatch+receive.
    if (row.kind === 'STOCK_TRANSFER') return this.buildTransferCalls(row.ref);
    if (row.kind === 'REP_SETTLEMENT_JOURNAL') {
      const call = await this.buildRepSettlementJournal(row.ref);
      return call ? [call] : null;
    }
    // Split-sale receipt carries its own externalId/idem (`<voucher>-PAY`) so it
    // never replays as the sale's push.
    if (row.kind === 'SALE_SPLIT_RECEIPT') {
      const call = await this.buildSplitReceipt(row.ref);
      return call ? [call] : null;
    }
    const one = await this.buildPayload(row);
    return one ? [one] : null;
  }

  /** Transient rate-limit: reschedule past the ERP window without spending an attempt. */
  private async softRetry(row: ErpOutbox, reason: string): Promise<void> {
    row.status = 'pending';
    row.error = reason;
    row.nextAttemptAt = new Date(Date.now() + RATE_LIMIT_BACKOFF_MS);
    await this.outbox.save(row);
    this.logger.log(
      `outbox ${row.kind} ${row.ref} rate-limited — retrying in ${RATE_LIMIT_BACKOFF_MS / 1000}s (attempt ${row.attempts}, not counted)`,
    );
  }

  /**
   * Dead-letter now, without spending the retry budget.
   *
   * For failures whose cause cannot change on its own. Burning five attempts and
   * an hour of backoff only delays the operator seeing a message they need to
   * act on.
   */
  private async failTerminal(row: ErpOutbox, error: string): Promise<void> {
    row.attempts += 1;
    row.error = error;
    row.status = 'dead_letter';
    await this.outbox.save(row);
    this.logger.warn(`outbox ${row.kind} ${row.ref} DEAD (terminal): ${error}`);
  }

  /**
   * Record a failed attempt and schedule the next.
   *
   * [transient] failures — the ERP unreachable or erroring — retry for as long as
   * it takes, hourly at worst: a sale does not stop having happened because the
   * ERP was down. Only a document the ERP answered and refused is dead-lettered,
   * after MAX_ATTEMPTS.
   */
  private async fail(
    row: ErpOutbox,
    error: string,
    opts: { transient?: boolean } = {},
  ): Promise<void> {
    row.attempts += 1;
    row.error = error;
    if (!opts.transient && row.attempts >= MAX_ATTEMPTS) {
      row.status = 'dead_letter';
    } else {
      row.status = 'pending';
      const backoffMs = Math.min(60_000 * row.attempts * row.attempts, TRANSIENT_BACKOFF_CAP_MS);
      row.nextAttemptAt = new Date(Date.now() + backoffMs);
    }
    await this.outbox.save(row);
    this.logger.warn(`outbox ${row.kind} ${row.ref} attempt ${row.attempts}: ${error}`);
  }

  /** Build the ERP request for a queued document, or null if its source is gone. */
  private async buildPayload(
    row: ErpOutbox,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    if (row.kind === 'CUSTOMER') return this.buildCustomer(row.ref);
    if (row.kind === 'VAN_STOCK_REQUEST') return this.buildVanStockRequest(row.ref);
    if (row.kind === 'SALE_INVOICE') return this.buildSale(row.ref);
    if (row.kind === 'SALES_RETURN') return this.buildReturn(row.ref);
    if (row.kind === 'SALES_ORDER') return this.buildOrder(row.ref);
    if (row.kind === 'STOCK_ADJUSTMENT') return this.buildAdjustment(row.ref);
    if (row.kind === 'CONTAINER_MOVEMENT') return this.buildContainerMovement(row.ref);
    // STOCK_TRANSFER is handled as two calls in buildCalls (buildTransferCalls).
    if (row.kind === 'PAYMENT') return this.buildPayment(row.ref);
    if (row.kind === 'CASH_SETTLEMENT') return this.buildSettlement(row.ref);
    // REP_SETTLEMENT_JOURNAL is handled in buildCalls (carries its own externalId/idem).
    return null;
  }

  /**
   * Build a balanced ERP manual journal that mirrors an EOD settlement's box→destination
   * transfers (DR destinations, CR rep boxes). The lines are reconstructed from the
   * settlement's ledger rows by the cash-accounts service; null means the accounts aren't
   * ERP-linked (the settlement then falls back to the legacy cash-settlement push).
   */
  private async buildRepSettlementJournal(
    settlementId: string,
  ): Promise<{ path: string; body: Record<string, unknown>; idem: string } | null> {
    const journal = await this.cashAccounts.buildSettlementJournal(settlementId);
    if (!journal) return null;
    return {
      path: 'journal-entries',
      idem: journal.externalId,
      body: {
        externalId: journal.externalId,
        description: journal.description,
        date: journal.date,
        lines: journal.lines,
      },
    };
  }

  /**
   * Build the ERP create/upsert call for a cash-van customer.
   *
   * `ref` is the customer_number, which is also the ERP `code` and the
   * Idempotency-Key — so a retry after a timeout cannot create a duplicate
   * customer in the ERP, and re-running an export is safe.
   *
   * Read at PUSH time, not at enqueue time: a customer edited while the ERP was
   * down should export its current details, not the ones it had when it was
   * first queued.
   */
  private async buildCustomer(
    ref: string,
  ): Promise<{ path: string; body: Record<string, unknown>; idem?: string } | null> {
    const c = await this.customers.findOne({ where: { customerNumber: ref } });
    if (!c) return null;
    // The rep read NOW, not when the row was queued: a customer handed to
    // another van while the ERP was down should arrive as his.
    const rep = c.repId
      ? await this.reps.findOne({ where: { id: c.repId }, select: { id: true, code: true } })
      : null;
    return {
      path: 'customers',
      idem: ref,
      body: erpCustomerBody({
        code: c.customerNumber,
        name: c.nameAr || c.customerName || c.customerNumber,
        phone: c.phone,
        email: c.email,
        taxNumber: c.tin,
        // JOD major here; the ERP scales it on receipt.
        creditLimit: c.creditLimit != null ? Number(c.creditLimit) : null,
        repCode: rep?.code ?? null,
      }),
    };
  }

  private async buildCustomerArea(
    ref: string,
  ): Promise<{ path: string; body: Record<string, unknown>; method: 'PATCH' } | null> {
    const map = await this.idmap.findOne({ where: { entity: 'customer', localId: ref } });
    if (!map?.erpId) return null;
    // The place the company uses: the flat area's name, or in TREE mode
    // "governorate - area" from the location tree. Read at drain time, so a
    // mode switch re-sends whichever is current.
    const rows: Array<{ area: string | null; city_code: string | null }> = await this.outbox.query(
      `SELECT c.city_code,
              CASE
                WHEN s.location_mode = 'TREE'
                  THEN CASE WHEN l.id IS NULL THEN NULL
                            WHEN g.id IS NULL THEN l.name_ar
                            ELSE g.name_ar || ' - ' || l.name_ar END
                ELSE a.name_ar
              END AS area
         FROM customers c
         LEFT JOIN app_settings s ON s.id = 1
         LEFT JOIN customer_areas a ON a.id = c.area_id AND a.deleted_at IS NULL
         LEFT JOIN locations l ON l.id = c.location_id AND l.deleted_at IS NULL
         LEFT JOIN locations g ON g.id = l.parent_id AND g.kind = 'GOVERNORATE' AND g.deleted_at IS NULL
        WHERE c.customer_number = $1
        LIMIT 1`,
      [ref],
    );
    if (!rows.length) {
      throw new TerminalPayloadError(`Customer ${ref} no longer exists in VanFlow.`);
    }
    // The governorate code rides along (ERP follow-up E2): the ERP files the
    // JoFotara invoice and needs the buyer's region. Only a well-formed code is
    // sent — the ERP refuses anything else, and with it the address beside it.
    // An ERP from before E2 ignores the field it does not know.
    const cityCode = rows[0].city_code?.trim().toUpperCase() ?? '';
    return {
      path: `customers/${map.erpId}`,
      body: {
        address: rows[0].area ?? null,
        ...(REGION_CODE.test(cityCode) ? { cityCode } : {}),
      },
      method: 'PATCH',
    };
  }

  /**
   * Tell the ERP who each customer's salesman is now (`CUSTOMER_SALESMAN`).
   *
   * Read when sent, not when queued: a customer moved twice before the drain
   * runs sends only where it ended up. Sent through the ERP's bulk
   * `POST customers/assign-salesmen`, which answers per row and never fails the
   * batch for one bad row, so each refusal is put back on its own customer.
   *
   * A customer left with no salesman is sent as `salesmanCode: null`, which
   * clears it in the ERP. Clears go in calls of their own: an ERP from before
   * clearing existed refuses the null as a validation error, and mixed into a
   * batch that would refuse the real assignments beside it too.
   */
  private async pushSalesmen(rows: ErpOutbox[]): Promise<void> {
    const refs = [...new Set(rows.map((r) => r.ref))];
    let found: Array<{
      customer_number: string;
      erp_id: string | null;
      erp_code: string | null;
      rep_id: string | null;
      rep_code: string | null;
      rep_name: string | null;
    }>;
    try {
      found = await this.outbox.query(
        `SELECT c.customer_number, m.erp_id, m.erp_code, c.rep_id,
                NULLIF(TRIM(r.code), '') AS rep_code, r.name_ar AS rep_name
           FROM customers c
           LEFT JOIN reps r ON r.id = c.rep_id
           LEFT JOIN LATERAL (
             SELECT erp_id, erp_code FROM erp_id_map
              WHERE entity = 'customer' AND local_id = c.customer_number
              ORDER BY updated_at DESC LIMIT 1
           ) m ON true
          WHERE c.customer_number = ANY($1::text[]) AND c.deleted_at IS NULL`,
        [refs],
      );
    } catch (e) {
      for (const row of rows) {
        await this.fail(row, e instanceof Error ? e.message : String(e), { transient: true });
      }
      return;
    }
    const byRef = new Map(found.map((f) => [f.customer_number, f]));

    const ready: Array<{ row: ErpOutbox; customerCode: string; salesmanCode: string | null }> = [];
    for (const row of rows) {
      const c = byRef.get(row.ref);
      if (!c) {
        await this.failTerminal(row, `Customer ${row.ref} no longer exists in VanFlow.`);
      } else if (!c.erp_id) {
        // Not in the ERP yet. Its export carries the salesman it has then, and
        // this row follows once the customer is mapped.
        await this.fail(row, 'waiting on a prerequisite that has not synced yet', { transient: true });
      } else if (!c.rep_id) {
        ready.push({ row, customerCode: c.erp_code || c.customer_number, salesmanCode: null });
      } else if (!c.rep_code) {
        await this.failTerminal(
          row,
          `Salesman ${c.rep_name ?? c.rep_id} has no code, so the ERP cannot match him. Give him a code, then retry.`,
        );
      } else {
        ready.push({ row, customerCode: c.erp_code || c.customer_number, salesmanCode: c.rep_code });
      }
    }

    const assigns = ready.filter((r) => r.salesmanCode !== null);
    const clears = ready.filter((r) => r.salesmanCode === null);
    for (const group of [assigns, clears]) {
      for (let i = 0; i < group.length; i += SALESMAN_BATCH) {
        await this.sendSalesmanBatch(group.slice(i, i + SALESMAN_BATCH));
      }
    }
  }

  private async sendSalesmanBatch(
    batch: Array<{ row: ErpOutbox; customerCode: string; salesmanCode: string | null }>,
  ): Promise<void> {
    const clearing = batch[0].salesmanCode === null;
    let res: Awaited<ReturnType<ErpHttpClient['post']>>;
    try {
      res = await this.erp.post(
        'customers/assign-salesmen',
        { assignments: batch.map((b) => ({ customerCode: b.customerCode, salesmanCode: b.salesmanCode })) },
        // Unique per call: these rows are re-sent whenever a salesman changes
        // again, and a key the ERP has seen would answer with the old result.
        `salesmen-${batch[0].row.id}-${batch[0].row.updatedAt.getTime()}-${batch.length}`,
      );
    } catch (e) {
      for (const b of batch) {
        await this.fail(b.row, e instanceof Error ? e.message : String(e), { transient: true });
      }
      return;
    }
    if (!res.ok) {
      // Only a clear can be refused for its shape: the ERP is from before it
      // could clear a salesman. No retry fixes that; updating the ERP does.
      if (clearing && (res.status === 400 || res.status === 422)) {
        for (const b of batch) {
          await this.failTerminal(
            b.row,
            'The customer has no salesman now, but this ERP cannot clear a salesman — it still shows the previous one. Update the ERP, then retry.',
          );
        }
        return;
      }
      for (const b of batch) {
        if (res.status === 429) await this.softRetry(b.row, res.error ?? 'RATE_LIMITED');
        else
          await this.fail(b.row, res.error ?? 'ERP refused the salesman assignment', {
            transient: res.status >= 500 || res.status === 408,
          });
      }
      return;
    }
    const data = (res.data as { data?: unknown } | null)?.data ?? res.data;
    const problems = new Map<string, string>();
    for (const p of ((data as { problems?: unknown } | null)?.problems ?? []) as Array<{
      customerCode?: string;
      problem?: string;
    }>) {
      if (p?.customerCode) problems.set(p.customerCode.trim().toUpperCase(), p.problem ?? 'refused');
    }
    for (const b of batch) {
      const problem = problems.get(b.customerCode.trim().toUpperCase());
      // A salesman or customer the ERP does not know yet may be created there
      // later, so it is retried a few times before it is dead-lettered.
      if (problem) {
        await this.fail(b.row, problem);
        continue;
      }
      if (await this.requeuedSinceRead(b.row)) continue;
      b.row.status = 'posted';
      b.row.error = null;
      b.row.resultRef = b.salesmanCode ?? 'cleared';
      await this.outbox.save(b.row);
    }
  }

  private async requeuedSinceRead(row: ErpOutbox): Promise<boolean> {
    if (row.kind !== 'CUSTOMER_AREA' && row.kind !== 'CUSTOMER_SALESMAN') return false;
    const fresh = await this.outbox.findOne({ where: { id: row.id } });
    return !!fresh && fresh.updatedAt.getTime() > row.updatedAt.getTime();
  }

  /**
   * Build the ERP's copy of an APPROVED van stock request.
   *
   * Informational only — it tells the warehouse what a van is owed. No stock
   * moves from it. The movement reaches the ERP separately, as the TRANSFER
   * voucher the office posts against the request, and pushing both as movements
   * here would double every request.
   *
   * Lines granted zero are dropped: the manager reviewed and refused them, so
   * putting them in front of the warehouse as work would be wrong.
   */
  private async buildVanStockRequest(
    requestId: string,
  ): Promise<{ path: string; body: Record<string, unknown>; idem: string } | null> {
    const req = await this.stockRequests.findOne({
      where: { id: requestId },
      relations: { items: true },
    });
    if (!req) return null;
    if (req.status !== 'approved' && req.status !== 'transferred' && req.status !== 'received') {
      // Queued then rejected/cancelled before the drain ran. Nothing to send,
      // and nothing that will change — dead-letter rather than retry forever.
      throw new TerminalPayloadError(
        `Stock request ${req.requestNumber} is ${req.status}; only approved requests go to the ERP.`,
      );
    }

    const lines = req.items
      .filter((i) => Number(i.approvedBaseQty ?? 0) > 0)
      .map((i) => ({
        skuCode: i.itemNumber,
        label: i.itemName,
        requestedQty: Math.round(Number(i.baseQty) || 0),
        approvedQty: Math.round(Number(i.approvedBaseQty) || 0),
      }))
      .filter((l) => l.approvedQty > 0);
    if (!lines.length) {
      throw new TerminalPayloadError(
        `Stock request ${req.requestNumber} has no approved lines to send.`,
      );
    }

    const rep = req.repId ? await this.reps.findOne({ where: { id: req.repId } }) : null;

    return {
      path: 'van-stock-requests',
      idem: req.requestNumber,
      body: {
        externalId: req.id,
        requestNumber: req.requestNumber,
        vanWarehouseCode: req.vanStoreNumber,
        ...(req.sourceStoreNumber ? { sourceWarehouseCode: req.sourceStoreNumber } : {}),
        ...(rep?.code ? { repCode: rep.code } : {}),
        ...(rep?.nameAr ? { repName: rep.nameAr } : {}),
        ...(req.note ? { note: req.note } : {}),
        requestedAt: req.createdAt.toISOString(),
        ...(req.decidedAt ? { approvedAt: req.decidedAt.toISOString() } : {}),
        lines,
      },
    };
  }

  /**
   * Build an ERP customer receipt from a confirmed cash-van collection. The
   * collection IS the payment receipt: pushed at the customer level (on-account),
   * allocated to an invoice only if a resolvable ERP invoice number is known.
   */
  private async buildPayment(
    collectionId: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const col = await this.collections.findOne({ where: { id: collectionId } });
    if (!col) return null;
    // A bounced cheque brought no money: the receipt must never reach the ERP.
    if (col.status === 'bounced') {
      throw new TerminalPayloadError('Cheque bounced before it reached the ERP — not sent.');
    }
    const customer = await this.customers.findOne({ where: { id: col.customerId } });
    if (!customer?.customerNumber) return null; // can't receipt without a customer code
    // Resolve to the ERP identity: ERP-origin customers carry a derived
    // `ERP-…` number the ERP can't match by code, so prefer the mapped ERP uuid
    // (customerId). Falls back to customerCode for van-native customers.
    const ref = await this.customerRef(customer.customerNumber);
    if (!('customerId' in ref) && !('customerCode' in ref)) return null;
    // WHICH VAN took the money in. Without it the ERP attributes the cash to the
    // warehouse on whichever invoice the receipt was allocated against — and a
    // receipt allocates FIFO across the customer's oldest open invoices, so that
    // is whoever made THAT sale, possibly weeks earlier and possibly a different
    // salesman. Every van then closed its day showing CASH COLLECTED 0.000.
    //
    // The API key cannot answer it: this deployment runs one shared key across
    // all the vans, so it is bound to no warehouse. The rep's code IS the ERP
    // warehouse code (one shared identity — see vanStoreOf), so naming the rep
    // who collected names the van.
    //
    // Name the MAN as well as the van. `warehouseCode` says which cash box;
    // `salesmanCode` says who carried the money, which is what the ERP books
    // to the van cash box and what the day-closing attributes the collection
    // to. The ERP treats salesmanCode as the declared identity and rejects an
    // unknown one outright, so send it only when the rep actually has a code —
    // an unattributed receipt still posting beats every collection failing.
    const rep = col.repId ? await this.reps.findOne({ where: { id: col.repId } }) : null;
    const isCheque = col.method === 'cheque';
    return {
      path: 'receipts',
      body: {
        externalId: collectionId,
        ...ref,
        amount: col.amount / 1000, // fils → JOD major (ERP expects decimal)
        paymentMethod: isCheque ? 'CHECK' : 'CASH',
        notes: col.note ?? undefined,
        // Taken against a named ERP invoice (a delivery rep collecting on the
        // invoice he delivered): allocate there, not FIFO.
        ...(col.erpInvoiceNumber ? { invoiceNumber: col.erpInvoiceNumber } : {}),
        ...(rep?.code ? { warehouseCode: rep.code, salesmanCode: rep.code } : {}),
        ...(isCheque ? await this.chequeFields(col, customer.customerName) : {}),
      },
    };
  }

  /**
   * The cheque itself, which the ERP now requires before it will take a CHECK
   * receipt at all.
   *
   * It used to accept one with no number and no due date, and the result was a
   * voucher naming a cheque nobody could identify: no Financial Paper was
   * created, and the voucher could never post, because posting builds the paper
   * out of exactly those two fields. The money sat in DRAFT with no journal
   * behind it. A 400 here is the better outcome — the salesman is holding the
   * cheque and can read it; nobody in the office can.
   *
   * A collection carries its cheques as rows, and the single-cheque form the
   * handsets send produces exactly one. Where a collection somehow holds
   * several, the first identifies the receipt and the rest are named in the
   * drawer field, because the ERP's paper is one cheque and silently dropping
   * the others would misstate what was handed over.
   *
   * The DRAWER is the customer who wrote the cheque, NOT `payee` — payee is who
   * it is payable to, which is us.
   */
  private async chequeFields(
    col: Collection,
    customerName: string | null | undefined,
  ): Promise<Record<string, string>> {
    // Ordered, so "the first cheque" is the same cheque on every attempt — an
    // unordered find could key one retry's receipt on a different paper.
    const rows = await this.cheques.find({
      where: { collectionId: col.id },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const first = rows[0];
    if (!first) return {};
    const out: Record<string, string> = {};
    const number = first.chequeNumber?.trim();
    const due = first.dueDate?.toString().slice(0, 10);
    // Stop here rather than let the ERP say no six times.
    //
    // The handsets send no due date, so a cheque arrives identified by number
    // alone and the ERP rejects it. Nothing about that changes with time: the
    // missing date has to be keyed off the paper cheque in the office. Retrying
    // it on a growing backoff only delays the message somebody needs to act on,
    // which is exactly what TerminalPayloadError exists to prevent.
    //
    // Named precisely, because this string is what the office reads in
    // GET /erp/outbox?status=dead_letter and what tells them which field to
    // fill via PATCH /cheques/:id/details.
    //
    // Every cheque, by the same rule the Export button and the dashboard's
    // "Complete cheque" form use (collections/cheque-gaps), so the three can
    // never disagree about whether a collection is ready to go.
    const gaps = chequeGaps(rows);
    if (gaps.length) {
      const missing = [...new Set(gaps.flatMap((g) => g.missing))];
      throw new TerminalPayloadError(
        `Cheque collection ${col.collectionNumber ?? col.id} is missing its ` +
          `${describeMissing(missing)}. The ERP will not register a cheque it ` +
          `cannot identify — open the collection and use "Complete cheque", ` +
          `which saves the details and pushes the receipt again.`,
      );
    }
    if (number) out.checkNumber = number;
    if (due) out.checkDueDate = due;
    const bank = first.bankName?.trim();
    if (bank) out.checkBankName = bank;
    const drawer = customerName?.trim();
    if (drawer) out.checkDrawerName = drawer;
    return out;
  }

  /**
   * Companion receipt for the PAID portion of a split sale. The invoice itself was
   * pushed as CREDIT (buildSale → paymentType CREDIT); this settles the paid part,
   * allocated to the ERP invoice number resolved from the id-map (populated by
   * mapVoucher once the SALE_INVOICE posts — this row is only enqueued after that,
   * so the number is available). Carries its OWN idempotency key (`<voucher>-PAY`)
   * so it never collides with the sale's push. Returns null if the sale is no
   * longer a split (e.g. edited) — nothing to receipt.
   */
  private async buildSplitReceipt(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown>; idem: string } | null> {
    const portion = await this.splitPaidPortion(voucherNumber);
    if (!portion) return null;
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header?.customerNumber) return null;
    const ref = await this.customerRef(header.customerNumber);
    if (!('customerId' in ref) && !('customerCode' in ref)) return null;
    // ERP invoice number for this sale (written by mapVoucher after it posted).
    const map = await this.idmap.findOne({
      where: { entity: 'voucher', localId: voucherNumber },
    });
    const invoiceNumber = map?.erpCode ?? undefined;
    const externalId = `${voucherNumber}-PAY`;
    // Same attribution as the sale this settles — the paid portion was taken in
    // by the van that made it, so the two halves of a split sale land on one
    // salesman's day rather than the invoice deciding for the cash.
    const lines = await this.lines.find({ where: { voucherNumber } });
    // One identity, two fields: the van store code and the salesman code are
    // the same string on this deployment (see vanStoreOf), so the receipt can
    // name both the cash box and the man without a second lookup.
    const van = this.vanStoreOf(lines, header.userCode);
    return {
      path: 'receipts',
      idem: externalId,
      body: {
        externalId,
        ...ref,
        amount: portion.amount, // JOD major (voucher payments are stored in JOD)
        paymentMethod: portion.paymentMethod,
        ...(invoiceNumber ? { invoiceNumber } : {}),
        warehouseCode: van,
        ...(van ? { salesmanCode: van } : {}),
      },
    };
  }

  /**
   * The van store for a voucher == the salesman code == the ERP warehouse code
   * (one shared identity). Prefer a line's own store, fall back to the voucher's
   * userCode (the salesman who created it).
   */
  private vanStoreOf(lines: VoucherTransaction[], userCode: string): string {
    for (const l of lines) {
      const s = l.storeNumber ?? l.fromStoreNumber ?? l.toStoreNumber;
      if (s) return s;
    }
    return userCode;
  }

  /** Build an ERP sales-order from a cash-van ORDER voucher (resolves UUIDs via id-map). */
  private async buildOrder(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) throw new TerminalPayloadError('Order not found');

    // TERMINAL: the ERP's sales-orders endpoint requires a customer, and an
    // order that was saved without one will never acquire one by waiting.
    if (!header.customerNumber) {
      throw new TerminalPayloadError(
        'Order has no customer. The ERP cannot accept an order without one — ' +
          'raise it again against a customer.',
      );
    }

    // NOT terminal: the customer may still be mid-export. Returning null retries
    // with backoff, which is exactly right while the customer outbox drains.
    const cust = await this.idmap.findOne({
      where: { entity: 'customer', localId: header.customerNumber },
    });
    // A code where the UUID belongs (written by the old customer export) is not
    // an ERP id: wait for the customer pull to map the real one.
    if (!cust?.erpId || !isErpUuid(cust.erpId)) return null;

    const lines = await this.lines.find({ where: { voucherNumber } });
    if (lines.length === 0) {
      throw new TerminalPayloadError('Order has no lines.');
    }
    const orderLines: Array<{
      skuId: string;
      quantity: number;
      sellingPrice: number;
      discountPercent: number;
    }> = [];
    const quotedPrice = await this.quotedOrderPricer(header, lines);
    for (const l of lines) {
      // Also not terminal — items mirror on the next catalogue sync.
      const sku = await this.idmap.findOne({ where: { entity: 'item', localId: l.itemNumber } });
      if (!sku?.erpId) return null;
      orderLines.push({
        skuId: sku.erpId,
        // Send the EXACT quantity — the ERP scales by QUANTITY_SCALE and accepts
        // decimals, so a 2.5-unit order must not be rounded to an integer here.
        quantity: Number(l.itemQty) || 0,
        // Carry the salesman's quoted price + discount (human units — the ERP
        // scales by MONEY_SCALE) so the sales order reflects what was offered,
        // not the ERP catalogue price.
        //
        // For a tax-exempt customer that is the price BEFORE cash-van took the
        // exemption out of it: the ERP applies the exemption itself, from its own
        // customer record — see quotedOrderPricer.
        sellingPrice: quotedPrice(l),
        discountPercent: Number(l.discountPercentage) || 0,
      });
    }
    // WHICH VAN THE ORDER WAS TAKEN FROM.
    //
    // The van store, the salesman code and the ERP warehouse code are one shared
    // identity, so the code is the whole of what the ERP needs to attach the
    // order to the right warehouse — this side holds no warehouse UUID to send.
    //
    // A code rather than `warehouseId` on purpose: the id-map that would resolve
    // one is filled by the warehouse sync, and an order must not have to wait on
    // that to be raised.
    //
    // NOT YET READ ON THE OTHER SIDE. The ERP's sales-orders schema does not
    // declare this field, and its validator DROPS undeclared keys rather than
    // rejecting them — so today this travels and is discarded, and the order is
    // stored with no warehouse exactly as before. Sending it is harmless and
    // makes the ERP-side change a one-file job; until that lands, do not read
    // `warehouseId` back off a van order and expect it to be set.
    const vanWarehouseCode = this.vanStoreOf(lines, header.userCode);
    return {
      path: 'sales-orders',
      body: {
        customerId: cust.erpId,
        ...(vanWarehouseCode ? { vanWarehouseCode } : {}),
        // The rep's note — delivery instructions, a PO reference. Sent for a
        // sale already; an order's was dropped here and never reached the ERP.
        ...(header.notes ? { notes: header.notes } : {}),
        lines: orderLines,
      },
    };
  }

  /**
   * The price the salesman quoted on each order line, as the ERP should see it.
   *
   * For a tax-exempt customer on tax-INCLUSIVE prices, VouchersService.create
   * takes the tax content out of every line's price before it stores the order
   * (1.160 → 1.000), so the van's own totals are tax-free. Sending that stored
   * price took the tax out TWICE on the ERP side: its order read 1.000 as a
   * tax-inclusive price and extracted 16% from it again, and the invoice raised
   * from the order applied the customer's exemption on top — the customer was
   * billed 0.862 for a 1.000 item.
   *
   * So the order goes as the salesman quoted it, tax included, and the ERP does
   * the whole calculation: the item's rate, the org's tax mode and the
   * customer's exemption — the same way it prices an order typed at its desk.
   *
   * The quoted price is rebuilt from the stored one and the item's rate (the
   * order keeps no copy of it). That lands on the quoted price to the fils, or
   * one fils off it, and the ERP's own strip brings it back to the van's net.
   * Nothing to rebuild when the voucher is not exempt, or the prices were
   * exclusive of tax — the stored price was never touched.
   */
  private async quotedOrderPricer(
    header: VoucherHeader,
    lines: VoucherTransaction[],
  ): Promise<(line: VoucherTransaction) => number> {
    const stored = (l: VoucherTransaction) => Number(l.unitPrice) || 0;
    if (!header.isTaxExempt) return stored;
    const view = await this.settings.get().catch(() => null);
    if (view?.taxCalcMethod !== 'INCLUSIVE') return stored;

    const itemNumbers = [...new Set(lines.map((l) => l.itemNumber))];
    const items = await this.itemCarts.find({ where: { itemNumber: In(itemNumbers) } });
    const ratePct = new Map(items.map((i) => [i.itemNumber, itemTaxPercent(i)]));
    return (l) => quotedPrice(stored(l), ratePct.get(l.itemNumber) ?? 0);
  }

  /**
   * Resolve a cash-van customer to the identity the ERP can look up: prefer the
   * ERP customer UUID (`customerId`, via the id-map) — required for ERP-origin
   * customers that have NO `code` (their cash-van number is the derived `ERP-…`,
   * which the ERP can't match → CUSTOMER_NOT_FOUND). Fall back to `customerCode`
   * for customers whose code IS their cash-van number.
   */
  private async customerRef(
    customerNumber: string | null | undefined,
  ): Promise<{ customerId: string } | { customerCode: string } | Record<string, never>> {
    if (!customerNumber) return {};
    const map = await this.idmap.findOne({
      where: { entity: 'customer', localId: customerNumber },
    });
    if (map?.erpId) return { customerId: map.erpId };
    return { customerCode: customerNumber };
  }

  /**
   * Resolve an item's tax rate% to the org's ERP `taxRateId`, so the ERP applies
   * the SAME tax the dashboard computed (without it the ERP silently taxes at 0%).
   * The ERP tax-rate list is cached for the process lifetime (rates rarely change;
   * a restart refreshes it).
   */
  private taxRateMap: Map<number, string> | null = null;
  private async taxRateIdForPct(pct: number): Promise<string | undefined> {
    if (!this.taxRateMap) {
      try {
        const { data } = await this.erp.list<{ id: string; percentage: number }>(
          'tax-rates',
          { pageSize: 100 },
        );
        this.taxRateMap = new Map(
          data.map((t) => [Math.round(Number(t.percentage) || 0), t.id]),
        );
      } catch {
        return undefined;
      }
    }
    return this.taxRateMap.get(Math.round(pct || 0));
  }

  /**
   * Resolve a local tobacco profile id → the ERP profile id (stored as `erpId`
   * on the synced profile). Returns undefined if unknown, in which case the ERP
   * rejects the line (surfacing the misconfiguration) rather than silently
   * dropping the tobacco tax.
   */
  private async erpTobaccoProfileId(localId: string | null | undefined): Promise<string | undefined> {
    if (!localId) return undefined;
    const p = await this.tobaccoProfiles.findOne({ where: { id: localId } }).catch(() => null);
    return p?.erpId ?? undefined;
  }

  /**
   * Classify a sale's payment for the ERP sales-invoice. A sale is PAID (the ERP
   * settles the invoice + posts a RECEIPT_VOUCHER + cash_receipt) when it has ≥1
   * non-CREDIT payment row and no CREDIT row; cheques count as paid (mapped to
   * CHECK). Otherwise the sale is on-account — send `paymentType: 'CREDIT'` so the
   * receivable stands and the credit limit is consumed. A split (paid + credit)
   * sale is treated as credit here; posting a companion receipt for the paid part
   * is a Phase-2 follow-up (see docs/SPEC-cash-sale-erp-export.md).
   */
  private async salePaymentFields(
    voucherNumber: string,
  ): Promise<{ paymentMethod?: string; paymentType: 'CASH' | 'CREDIT' }> {
    const rows = await this.payments.find({ where: { voucherNumber } });
    const paidRows = rows.filter((p) => p.paymentType !== 'CREDIT');
    const hasCredit = rows.some((p) => p.paymentType === 'CREDIT');

    // No money captured at the point of sale, or a credit portion exists → on-account.
    if (paidRows.length === 0 || hasCredit) return { paymentType: 'CREDIT' };

    // Fully paid: the ERP records ONE method for the full invoice total, so pick
    // the method carrying the most value.
    const byMethod = new Map<string, number>();
    for (const p of paidRows) {
      byMethod.set(p.paymentType, (byMethod.get(p.paymentType) ?? 0) + (Number(p.amount) || 0));
    }
    const dominant = [...byMethod.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return { paymentMethod: ERP_PAYMENT_METHOD[dominant] ?? 'CASH', paymentType: 'CASH' };
  }

  /**
   * The PAID portion of a SPLIT (part-paid / part-credit) sale — its total paid
   * amount (JOD major) + the dominant method. Returns null when the sale is not a
   * split (fully paid, fully credit, or no payments), i.e. there is nothing to
   * settle with a companion receipt. A split = ≥1 non-CREDIT row AND a CREDIT row.
   */
  private async splitPaidPortion(
    voucherNumber: string,
  ): Promise<{ amount: number; paymentMethod: string } | null> {
    const rows = await this.payments.find({ where: { voucherNumber } });
    const paidRows = rows.filter((p) => p.paymentType !== 'CREDIT');
    const hasCredit = rows.some((p) => p.paymentType === 'CREDIT');
    if (paidRows.length === 0 || !hasCredit) return null;

    const byMethod = new Map<string, number>();
    let amount = 0;
    for (const p of paidRows) {
      const v = Number(p.amount) || 0;
      amount += v;
      byMethod.set(p.paymentType, (byMethod.get(p.paymentType) ?? 0) + v);
    }
    if (amount <= 0) return null;
    const dominant = [...byMethod.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return { amount, paymentMethod: ERP_PAYMENT_METHOD[dominant] ?? 'CASH' };
  }

  /**
   * Quantity in the shape the ERP accepts: `z.number().int().positive()`.
   *
   * Van lines are `numeric(14,3)`, so a fractional or zero quantity is storable
   * here but rejected outright by the ERP. Rounding it would silently desync the
   * two systems' totals — the van's invoice and the ERP's would disagree on what
   * was sold — so this throws instead, naming the item. pushOne turns that into a
   * failed outbox row whose `error` says exactly what to fix, rather than the
   * opaque "HTTP 400" the ERP would otherwise return.
   */
  private erpQty(raw: unknown, itemNumber: string, voucherNumber: string): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(
        `${voucherNumber}: item ${itemNumber} has quantity "${String(raw)}" — the ERP requires a positive quantity`,
      );
    }
    if (!Number.isInteger(n)) {
      throw new Error(
        `${voucherNumber}: item ${itemNumber} has fractional quantity ${n} — the ERP only accepts whole units, and rounding would desync the invoice totals`,
      );
    }
    return n;
  }

  /**
   * The ERP SKU each line of ONE voucher posts against: the VARIANT's own SKU
   * when the line was entered in a unit that has one, else the item's base SKU
   * (`item_number`, which is the base SKU by construction).
   *
   * Without this a red sale posted against the base SKU and the ERP's own
   * per-colour stock diverged from the van's on the very first sale (spec §5.3).
   *
   * Resolved for the whole voucher in ONE query — a lookup per line is an N+1 on
   * a path that runs for every document the van pushes. A voucher whose lines
   * carry no unit at all skips the query entirely.
   */
  private async erpSkuResolver(
    lines: VoucherTransaction[],
  ): Promise<(line: VoucherTransaction) => string> {
    const unitIds = [
      ...new Set(lines.map((l) => l.itemUnitId).filter((id): id is string => !!id)),
    ];
    if (unitIds.length === 0) return (l) => l.itemNumber;
    const units = await this.itemUnits.find({ where: { id: In(unitIds) } });
    const skuByUnit = new Map(
      units.filter((u) => u.erpSkuCode).map((u) => [u.id, u.erpSkuCode!]),
    );
    // A unit with no erp_sku_code was authored in the dashboard, not synced —
    // the ERP has never heard of it, so its line falls back to the base SKU.
    return (l) => (l.itemUnitId ? skuByUnit.get(l.itemUnitId) : undefined) ?? l.itemNumber;
  }

  private async buildSale(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) return null;
    const lines = await this.lines.find({ where: { voucherNumber } });
    const skuOf = await this.erpSkuResolver(lines);
    const items = await Promise.all(
      lines.map(async (l) => {
        // quantity is in BASE pieces (item_qty), so send the per-PIECE price.
        // For base-unit lines (unit_base_qty = 1) this equals unit_price exactly
        // — and a variant's divisor is 1 too, since a colour is one piece.
        const baseQty = l.unitBaseQty && l.unitBaseQty > 0 ? l.unitBaseQty : 1;
        const base = {
          skuCode: skuOf(l), // the variant's SKU, else the item's base SKU
          quantity: this.erpQty(l.itemQty, l.itemNumber, voucherNumber),
          unitPrice: (Number(l.unitPrice) || 0) / baseQty, // JOD major, per base piece
          discount: Number(l.discountValue) || 0, // resolved line discount (incl header share)
        };
        // Tobacco line: send the flag + ERP profile id + consumer price (no
        // taxRateId — the ERP re-computes the tobacco tax authoritatively).
        if (l.isTobaccoLine) {
          const erpProfileId = await this.erpTobaccoProfileId(l.tobaccoTaxProfileId);
          return {
            ...base,
            isTobaccoLine: true,
            tobaccoTaxProfileId: erpProfileId,
            consumerPrice: (l.consumerPriceFils ?? 0) / 1000, // JOD major per base piece
          };
        }
        return { ...base, taxRateId: await this.taxRateIdForPct(Number(l.taxPercentage) || 0) };
      }),
    );
    // Cash/cheque/card/transfer sales carry paymentMethod so the ERP settles the
    // invoice (records the payment + RECEIPT_VOUCHER journal); credit sales send
    // paymentType CREDIT and stay as a receivable. Without this the ERP booked
    // EVERY van sale as credit. (docs/SPEC-cash-sale-erp-export.md)
    const payment = await this.salePaymentFields(voucherNumber);
    return {
      path: 'sales-invoices',
      body: {
        externalId: voucherNumber,
        deviceId: header.userCode,
        ...(await this.customerRef(header.customerNumber)),
        warehouseCode: this.vanStoreOf(lines, header.userCode), // attribute to the van
        invoiceDate: header.inDate,
        ...(header.notes ? { notes: header.notes } : {}),
        ...payment,
        ...(await this.creditOverrideFor(voucherNumber)),
        items,
      },
    };
  }

  /**
   * The approval that lets this sale past the customer's credit limit, if there
   * was one.
   *
   * WHY THE PUSH HAS TO CARRY IT: the ERP re-runs its own credit check on every
   * on-account sale and refuses with CREDIT_LIMIT_EXCEEDED. It has no way to
   * know a supervisor already said yes, so an approved sale pushed without this
   * sat in the outbox for ever — goods gone from the van, nothing in the
   * accounts. The two systems each enforced the limit correctly and the sale
   * fell down the gap between them.
   *
   * Only an APPROVED request counts, and only one of this type: a discount or a
   * price-override approval authorises something else entirely and must not
   * double as permission to exceed a credit limit.
   *
   * Returns `{}` when there was none, so the field is simply absent from the
   * body — an ordinary sale is still checked the ordinary way.
   */
  private async creditOverrideFor(
    voucherNumber: string,
  ): Promise<Record<string, unknown>> {
    const approval = await this.approvals
      .findOne({
        where: {
          type: 'CREDIT_OVER_LIMIT',
          status: 'approved',
          resultVoucher: voucherNumber,
        },
        order: { decidedAt: 'DESC' },
      })
      .catch(() => null);
    if (!approval) return {};

    const reviewer = approval.reviewerUser
      ? await this.users.findOne({ where: { id: approval.reviewerUser } }).catch(() => null)
      : null;

    return {
      creditOverride: {
        // The approval id is also the ERP's replay key: the outbox retries, and
        // one decision must not be recorded as several exceptions.
        approvalRef: approval.id,
        // A name, not a uuid: this is read by whoever audits credit decisions in
        // the ERP, where a VanFlow user id means nothing.
        approvedBy: reviewer?.name ?? approval.reviewerUser ?? 'unknown',
        reason: approval.decisionNote ?? null,
      },
    };
  }

  private async buildReturn(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) return null;
    // The ERP needs the ORIGINAL ERP invoice number; resolve it from the
    // referenced sale's push result.
    const ref = header.referenceVoucherNumber;
    if (!ref) {
      throw new TerminalPayloadError(
        'Return has no source sale. Re-raise it through Return-by-item so it can ' +
          'be matched to the sales it came from.',
      );
    }
    const map = await this.idmap.findOne({ where: { entity: 'voucher', localId: ref } });
    const originalInvoiceNumber = map?.erpCode ?? ref;
    const lines = await this.lines.find({ where: { voucherNumber } });
    const skuOf = await this.erpSkuResolver(lines);
    // Damaged/expired returns are quarantined: push the stock to the configured
    // damaged warehouse, not the van, so the ERP does not re-add it to sellable
    // van stock. Null (feature off / unset) → the van, as before. See
    // docs/SPEC-damaged-expired-returns.md §8b.
    const damagedWh = await this.settings.damagedReturnWarehouseCode();
    const vanStore = this.vanStoreOf(lines, header.userCode);
    const warehouseCode = damagedWh ?? vanStore;
    // How the customer was paid back — the salesman's choice, kept at intake
    // (vouchers/returns/return-payment). Sent so the ERP refunds from the van's
    // cash box exactly when the salesman paid cash, instead of guessing from how
    // the original sale was paid. An older ERP strips both keys and keeps
    // guessing. See docs/SPEC-cash-returns.md §5.4.
    const paidRows = await this.payments.find({ where: { voucherNumber } });
    const refundMethod =
      paidRows.length > 0 && paidRows.every((p) => p.paymentType === 'CASH') ? 'CASH' : 'CREDIT';
    return {
      path: 'sales-returns',
      body: {
        externalId: voucherNumber,
        deviceId: header.userCode,
        ...(await this.customerRef(header.customerNumber)),
        warehouseCode, // van, or the damaged warehouse for a damaged/expired return
        ...(damagedWh ? { reason: 'Damaged/expired return (quarantine)' } : {}),
        // The rep's reason and note, as typed ("سبب: … — …"). The ERP keeps it as
        // the credit note's reason when no quarantine reason is set.
        ...(header.notes ? { notes: header.notes } : {}),
        originalInvoiceNumber,
        refundMethod,
        // The cash left the VAN, even when the goods go to the damaged warehouse.
        ...(refundMethod === 'CASH' ? { refundWarehouseCode: vanStore } : {}),
        lines: lines.map((l) => ({
          skuCode: skuOf(l), // red goes back to the red SKU, not the base one
          quantity: this.erpQty(l.itemQty, l.itemNumber, voucherNumber),
        })),
      },
    };
  }

  /** Build an ERP stock-adjustment from a cash-van IN/OUT voucher. */
  private async buildAdjustment(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) return null;
    const lines = await this.lines.find({ where: { voucherNumber } });
    if (!lines.length) return null;
    const skuOf = await this.erpSkuResolver(lines);
    return {
      path: 'stock-adjustments',
      body: {
        externalId: voucherNumber,
        deviceId: header.userCode,
        warehouseCode: this.vanStoreOf(lines, header.userCode),
        type: header.transKind === 'IN' ? 'IN' : 'OUT',
        items: lines.map((l) => ({
          skuCode: skuOf(l),
          quantity: exactQty(l.itemQty),
        })),
      },
    };
  }

  /**
   * A CONTAINER_IN / CONTAINER_OUT voucher → the ERP's container ledger.
   *
   * Not a stock adjustment, although it looks like one: the ERP has to record
   * WHICH CUSTOMER is holding the packaging, and `stock_adjustments` has no
   * customer column. The ERP endpoint posts the stock movement itself and
   * writes the ledger row in the same transaction.
   *
   * `externalId` is the voucher number, which is what makes a retry idempotent
   * — the same guarantee every other builder here relies on.
   *
   * No money is sent, because there is none: a container has no value and the
   * ERP must not raise a credit note, a journal or a tax line for one.
   */
  private async buildContainerMovement(
    voucherNumber: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) return null;
    const lines = await this.lines.find({ where: { voucherNumber } });
    if (!lines.length) return null;
    // A container movement without a customer has nobody to attribute the
    // packaging to, so there is nothing the ERP could usefully record. Dropped
    // rather than retried: no amount of retrying supplies a customer.
    if (!header.customerNumber) {
      this.logger.warn(
        `container movement ${voucherNumber} has no customer — nothing to attribute, dropping`,
      );
      return null;
    }
    const skuOf = await this.erpSkuResolver(lines);
    return {
      path: 'container-movements',
      body: {
        externalId: voucherNumber,
        direction: header.transKind === 'CONTAINER_IN' ? 'IN' : 'OUT',
        customerCode: header.customerNumber,
        salesmanCode: header.userCode,
        warehouseCode: this.vanStoreOf(lines, header.userCode),
        movedAt: header.inDate?.toISOString() ?? new Date().toISOString(),
        items: lines.map((l) => ({
          skuCode: skuOf(l),
          quantity: exactQty(l.itemQty),
        })),
      },
    };
  }

  /**
   * A van-to-van (or store-to-van) TRANSFER → TWO immediate ERP stock-adjustments:
   * an OUT from the source warehouse + an IN to the destination. This moves ERP
   * stock RIGHT AWAY (the ERP `stock-transfers` document would instead sit
   * PENDING_DISPATCH and not touch stock until dispatch+receive). Each call has a
   * distinct externalId (`<voucher>-OUT` / `<voucher>-IN`) so a retry replays both
   * idempotently. The cash-van side already moved its own stock via the one
   * TRANSFER voucher — no extra IN/OUT vouchers locally.
   */
  private async buildTransferCalls(
    voucherNumber: string,
  ): Promise<Array<{ path: string; body: Record<string, unknown>; idem: string }> | null> {
    const header = await this.headers.findOne({ where: { voucherNumber } });
    if (!header) return null;
    const lines = await this.lines.find({ where: { voucherNumber } });
    if (!lines.length) return null;
    const from = lines.find((l) => l.fromStoreNumber)?.fromStoreNumber;
    const to = lines.find((l) => l.toStoreNumber)?.toStoreNumber;
    if (!from || !to) return null; // a transfer needs both endpoints
    const skuOf = await this.erpSkuResolver(lines);
    const items = lines.map((l) => ({
      skuCode: skuOf(l),
      quantity: exactQty(l.itemQty),
    }));
    return [
      {
        path: 'stock-adjustments',
        idem: `${voucherNumber}-OUT`,
        body: {
          externalId: `${voucherNumber}-OUT`,
          deviceId: header.userCode,
          warehouseCode: from,
          type: 'OUT',
          items,
        },
      },
      {
        path: 'stock-adjustments',
        idem: `${voucherNumber}-IN`,
        body: {
          externalId: `${voucherNumber}-IN`,
          deviceId: header.userCode,
          warehouseCode: to,
          type: 'IN',
          items,
        },
      },
    ];
  }

  /**
   * Build an ERP cash-settlement request from a salesman settlement record.
   * Records the admin receiving cash from the salesman (internal cash transfer).
   * The ERP creates a van_cash_settlement financial transaction for accounting.
   */
  private async buildSettlement(
    settlementId: string,
  ): Promise<{ path: string; body: Record<string, unknown> } | null> {
    const s = await this.salesmanSettlements.findOne({ where: { id: settlementId } });
    if (!s) return null;
    const receivedFils = Number(s.receivedFils);
    if (receivedFils <= 0) return null; // nothing was handed over — skip ERP entry
    // Resolve the salesman's van warehouse code via the rep → user code relationship.
    // The rep_id links to the reps table; query via the rep entity to get the code.
    const rep = await this.idmap.findOne({ where: { entity: 'rep', localId: s.repId } }).catch(() => null);
    return {
      path: 'cash-settlements',
      body: {
        externalId: settlementId,
        deviceId: rep?.erpCode ?? s.repId,
        amount: receivedFils / 1000, // fils → JOD major
        date: s.periodTo,
        note: s.note ?? undefined,
      },
    };
  }

  /**
   * The ERP's GL outcome for a pushed document.
   *
   * Both fields are documented on the sales-invoice response only, so a missing
   * `journalId` elsewhere means "not reported", never "not posted" — which is
   * why `warnOnPostingGap` restricts its alarm to SALE_INVOICE.
   */
  /**
   * Mirror the JoFotara QR and status off a sales-invoice reply, when it has them.
   *
   * The ERP files the invoice with the government as part of accepting it (its
   * auto-submit switch — mirrored here as `app_settings.jofotara_auto_submit`),
   * so the create reply can already name the QR. Writing it here is the
   * difference between a QR the rep can print and one that appears after they
   * have driven away.
   *
   * Only ever FILLS IN: a blank in the reply never erases a QR we already hold,
   * because an ERP that answers without the field (an older build, a reply shape
   * that changes) must not undo a good value. Best-effort by design — the sale
   * itself has already posted, so failing to record a QR must not fail it.
   */
  private async captureJofotaraFromReply(
    voucherNumber: string,
    data: unknown,
  ): Promise<void> {
    const found = this.extractJofotara(data);
    if (!found.qrCode && !found.status) return;
    try {
      // One statement, and the COALESCEs say the rule outright: a QR is only
      // ever filled in, never replaced (a replayed push must not clobber the
      // one the poll may since have corrected), while a status that IS present
      // in the reply is the newer fact and wins.
      await this.headers.manager.query(
        `UPDATE voucher_headers
            SET jofotara_qr_code = COALESCE(jofotara_qr_code, $2),
                jofotara_status  = COALESCE($3, jofotara_status)
          WHERE voucher_number = $1`,
        [voucherNumber, found.qrCode, found.status],
      );
    } catch (e) {
      this.logger.warn(
        `could not record the JoFotara QR for voucher ${voucherNumber}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /**
   * Posted SALEs still missing a QR, narrowed by `tail` (the window, order and
   * paging the caller wants). One definition of "candidate" for both passes of
   * reconcileJofotaraQr, so the fresh pass and the backlog pass cannot drift
   * into asking about different sets.
   */
  private qrCandidates(tail: string): Promise<
    Array<{
      id: string;
      voucher_number: string;
      jofotara_status: string | null;
      jofotara_qr_code: string | null;
      invoice_number: string;
    }>
  > {
    return this.headers.manager.query(
      `SELECT h.id, h.voucher_number, h.jofotara_status, h.jofotara_qr_code,
              m.erp_code AS invoice_number
         FROM voucher_headers h
         JOIN erp_id_map m
           ON m.entity = 'voucher' AND m.erp_id = h.voucher_number
          AND m.erp_code IS NOT NULL AND m.erp_code <> ''
        WHERE h.is_posted = TRUE
          AND h.trans_kind = 'SALE'
          AND h.jofotara_qr_code IS NULL
          AND (h.jofotara_status IS NULL OR h.jofotara_status NOT IN ('REJECTED', 'ERROR'))
        ${tail}`,
    );
  }

  /**
   * The QR and status out of an ERP reply. Two shapes are read:
   *
   *   - flat `jofotaraQrCode` / `jofotaraStatus`, at either nesting;
   *   - `jofotara: { qrCode, status }`, which is what the ERP's own
   *     `POST sales-invoices` and `POST sales-returns` answer with
   *     (joFotaraFilingForApi). Without this the QR a return's reply carried was
   *     dropped, and a return has no other way to get one.
   */
  private extractJofotara(data: unknown): {
    qrCode: string | null;
    status: string | null;
  } {
    if (!data || typeof data !== 'object') return { qrCode: null, status: null };
    const top = data as Record<string, unknown>;
    const d = (top.data as Record<string, unknown> | undefined) ?? top;
    const obj = (v: unknown): Record<string, unknown> | undefined =>
      v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
    const filing = obj(d?.jofotara) ?? obj(top.jofotara);
    const str = (v: unknown): string | null =>
      typeof v === 'string' && v.trim() !== '' ? v : null;
    return {
      qrCode: str(d?.jofotaraQrCode) ?? str(top.jofotaraQrCode) ?? str(filing?.qrCode),
      status: str(d?.jofotaraStatus) ?? str(top.jofotaraStatus) ?? str(filing?.status),
    };
  }

  private extractPostingInfo(data: unknown): {
    journalId: string | null;
    paymentSkipped: boolean;
  } {
    if (!data || typeof data !== 'object') {
      return { journalId: null, paymentSkipped: false };
    }
    const top = data as Record<string, unknown>;
    const d = (top.data as Record<string, unknown> | undefined) ?? top;
    return {
      journalId: typeof d?.journalId === 'string' ? d.journalId : null,
      paymentSkipped: d?.paymentSkipped === true,
    };
  }

  /**
   * Surface the two silent failure modes the ERP deliberately does not raise as
   * errors. Neither is retryable — both need a human to fix ERP configuration —
   * so this logs rather than failing the row, which is already `posted`.
   */
  private warnOnPostingGap(row: ErpOutbox): void {
    if (row.kind !== 'SALE_INVOICE') return;
    if (!row.journalId) {
      this.logger.warn(
        `Sale ${row.ref} (ERP ${row.resultRef ?? '?'}) posted with NO GL journal. ` +
          'The invoice and stock committed, but nothing reached the ledger — the ' +
          'org likely has no payment-method account mapped ' +
          '(PAYMENT_METHOD_ACCOUNT_NOT_CONFIGURED). Fix it in the ERP under ' +
          'Settings → Finance → Payment Method Accounts. Do NOT re-push.',
      );
    }
    if (row.paymentSkipped) {
      this.logger.warn(
        `Sale ${row.ref} (ERP ${row.resultRef ?? '?'}) was booked as CREDIT: the ERP ` +
          'refused the inline payment, most likely an approval workflow. Cash was ' +
          'collected in the van but is not in the ERP books.',
      );
    }
  }

  /** The created record's ERP id, when the reply carries one that is a UUID. */
  private extractErpUuid(data: unknown): string | null {
    if (!data || typeof data !== 'object') return null;
    const top = data as Record<string, unknown>;
    const d = (top.data as Record<string, unknown> | undefined) ?? top;
    const id = d?.id;
    return typeof id === 'string' && isErpUuid(id) ? id : null;
  }

  private extractResultRef(data: unknown): string | null {
    if (data && typeof data === 'object') {
      const top = data as Record<string, unknown>;
      // Success: the ERP document, wrapped as { data: {...} }.
      const d = (top.data as Record<string, unknown> | undefined) ?? top;
      const num =
        d?.invoiceNumber ?? d?.returnNumber ?? d?.transferNumber ?? d?.paymentId;
      if (typeof num === 'string') return num;
    }
    return null;
  }

  private async mapVoucher(voucherNumber: string, erpInvoiceNumber: string): Promise<void> {
    let m = await this.idmap.findOne({ where: { entity: 'voucher', erpId: voucherNumber } });
    if (!m) m = this.idmap.create({ entity: 'voucher', erpId: voucherNumber });
    m.localId = voucherNumber;
    m.erpCode = erpInvoiceNumber;
    await this.idmap.save(m);
  }
}
