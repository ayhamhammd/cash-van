import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { Cheque } from '../collections/entities/cheque.entity';
import { chequeGaps, describeMissing, type ChequeGap } from '../collections/cheque-gaps';

import { ItemCart } from '../items/entities/item-cart.entity';
import { TobaccoTaxProfile } from '../items/entities/tobacco-tax-profile.entity';
import { Warehouse } from '../warehouses/entities/warehouse.entity';
import { Rep } from '../reps/entities/rep.entity';
import { provisionRep } from '../reps/rep-provision';
import { User } from '../users/entities/user.entity';
import { Customer } from '../customers/entities/customer.entity';
import { Unit } from '../units/entities/unit.entity';
import { ItemUnit } from '../units/entities/item-unit.entity';
import { ProductCategory } from '../products/entities/product-category.entity';
import { CustomerPrice } from '../products/entities/customer-price.entity';
import { PriceList } from '../products/entities/price-list.entity';
import { PriceListItem } from '../products/entities/price-list-item.entity';
import { Collection } from '../collections/entities/collection.entity';
import { VoucherHeader } from '../vouchers/entities/voucher-header.entity';
import { VoucherTransaction } from '../vouchers/entities/voucher-transaction.entity';
import { SettingsService } from '../settings/settings.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { ErpHttpClient } from './erp-http.client';
import { unpostedDebtByCustomer, withUnposted } from './unposted-debt';
import { OUTBOX_KIND_BY_TRANS } from './outbox-enqueue';
import { erpCustomerBody, erpWarnings } from './erp-customer-payload';
import { ErpOutboxService } from './erp-outbox.service';
import { ErpOutbox } from './entities/erp-outbox.entity';
import { ErpIdMap } from './entities/erp-id-map.entity';
import { ErpSyncCursor } from './entities/erp-sync-cursor.entity';
import { ErpMovementRetry } from './entities/erp-movement-retry.entity';
import { ErpInvoice } from './entities/erp-invoice.entity';
import { Payment } from '../vouchers/entities/payment.entity';
import {
  buildOrderSale,
  orderSaleNumber,
  type ErpInvoiceDetail,
  type ResolvedItem,
} from './order-invoice-sale';
import { ErpOutboxKind } from './entities/erp-outbox.entity';
import { buildStoreResolver, repeatedStockRows, UNSTABLE_SNAPSHOT_MESSAGE } from './van-stock-snapshot';
import { decideSalesmanSync, normalizeSalesmanCode } from './customer-salesman-sync';

const ORDER_INVOICE_REREAD = 'erp_invoice_order_reread';

/** cash-van voucher kind → ERP outbox kind (per-kind outbound, same kind preserved). */
// Read from process.env for the same reason as ERP_OUTBOX_DRAIN_MS: @Interval()
// runs at class-definition time, before DI. Validated in validation.schema.ts.
const PULL_INTERVAL_MS = parseInt(process.env.ERP_PULL_INTERVAL_MS ?? '300000', 10);

/** ERP `GET customers/by-code/{code}/balance` — figures in major units. */
export interface ErpBalance {
  customerId: string;
  customerCode: string;
  customerName: string;
  balance: number;
  creditLimit: number;
}

/**
 * ERP `GET customers/{id|by-code/code}/credit` — the credit position AS THE ERP
 * ENFORCES IT, in major units.
 *
 * Deliberately NOT the same as ErpBalance. `balance` here is the open
 * receivable the credit check actually uses; the balance endpoint returns the
 * statement balance, which legitimately differs. Asking the wrong one is how a
 * supervisor ends up approving against a number the ERP will not recognise.
 */
export interface ErpCreditState {
  customerId: string;
  customerCode: string;
  customerName: string;
  balance: number;
  creditLimit: number;
  available: number;
  creditHold: boolean;
  /** False when no limit is configured — NOT the same as a limit of zero. */
  enforced: boolean;
  addAmount: number;
  allowed: boolean;
  reason: 'OK' | 'CREDIT_HOLD' | 'LIMIT_EXCEEDED' | 'NOT_ENFORCED';
  overBy: number;
}

/** One posting line of an ERP customer statement (major units). */
export interface ErpStatementLine {
  date: string | null;
  /**
   * The ERP's own kind.
   *
   * JOURNAL is a voucher posted straight to the customer's ledger account — an
   * opening balance is the common one. It was missing here, and every consumer
   * that branched on "INVOICE or else" therefore called a debit voucher a
   * payment, which says the opposite of what it is.
   */
  type: 'INVOICE' | 'PAYMENT' | 'CREDIT_NOTE' | 'JOURNAL';
  reference: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

/** ERP `GET customers/by-code/{code}/statement` — ledger with running balance. */
export interface ErpStatement {
  customerId: string;
  customerCode: string;
  customerName: string;
  creditLimit: number;
  from: string | null;
  to: string | null;
  openingBalance: number;
  closingBalance: number;
  lines: ErpStatementLine[];
}

/**
 * ERP `GET accounts/by-code/{code}/statement` — one GL account's movements with
 * a running balance, major units, debit-positive. Same line shape as a customer
 * statement, so one parser reads both.
 */
/** One salesman's sales from GET /reports/sales-by-salesman. Major units. */
export interface ErpSalesPart {
  invoiceCount: number;
  netExTax: number;
  tax: number;
  total: number;
}
export interface ErpSalesmanSales {
  salesmanId: string;
  code: string;
  name: string;
  cash: ErpSalesPart;
  credit: ErpSalesPart;
  total: ErpSalesPart;
}

export interface ErpAccountStatement {
  accountId: string;
  accountCode: string;
  accountName: string;
  accountType: string;
  from: string | null;
  to: string | null;
  openingBalance: number;
  closingBalance: number;
  totalDebit: number;
  totalCredit: number;
  lines: ErpStatementLine[];
}

/** ERP `GET accounts/by-code/{code}/balance` — one GL account, major units. */
export interface ErpAccountBalance {
  accountId: string;
  accountCode: string;
  accountName: string;
  accountType: string;
  balance: number;
  totalDebit: number;
  totalCredit: number;
}

/**
 * A live balance handed to a controller. `source` distinguishes a real ERP
 * figure from a gap so the UI never shows a stale/guessed number as if it were
 * the ERP's — `unavailable` carries a `reason` (unlinked | erp_off | fetch_failed).
 */
export interface ErpLiveBalance {
  source: 'erp' | 'unavailable';
  reason: string | null;
  balance: number | null;
  creditLimit?: number;
  accountCode?: string;
  accountName?: string;
}

/** A SKU row from the ERP `GET /api/v1/skus` (prices already in major units). */
interface ErpSku {
  id: string;
  sku: string;
  label?: string;
  /** The unit name for this SKU (e.g. حبة / طرد). Same as `label` on the ERP. */
  unitLabel?: string;
  barcode?: string | null;
  sellingPrice?: number | string;
  unitCost?: number | string;
  /** The real product name, shared across all of a product's unit-SKUs. */
  productName?: string;
  /** Groups all unit-SKUs of one product. */
  productId?: string;
  /** The product's ERP category (its deepest level). */
  categoryId?: string | null;
  /** True for the base (smallest) sellable unit — its multiplier is 1. */
  isBaseUnit?: boolean;
  /** Pieces (base units) this SKU's unit represents (1 for base, 30 for a طرد of 30). */
  unitMultiplier?: number | string;
  isActive?: boolean;
  /** Product image URL (relative to the ERP origin, e.g. /uploads/<org>/x.png). */
  imageUrl?: string | null;
  // ── Tobacco tax (resolved SKU→product on the ERP; see /skus) ────────────────
  isTobaccoProduct?: boolean;
  tobaccoTaxProfileId?: string | null; // ERP profile id
  consumerPrice?: number | string | null; // JOD major
  // ── Returnable packaging (product-level; see ERP migration 0181) ───────────
  /** This item IS an empty container (bucket, crate, basket). */
  isReturnableContainer?: boolean;
  /** The container this item ships in — the container product's BASE sku id. */
  containerSkuId?: string | null;
  /** Fallback when that sku is not in erp_id_map yet; matches ItemCart.itemNumber. */
  containerSkuCode?: string | null;
  /** Containers per base piece: 1 per 6 kg tub, 4 per carton of four. */
  containersPerBaseUnit?: number | string | null;
}

/** A tobacco tax profile from the ERP `GET /api/v1/tobacco-tax-profiles`. */
interface ErpTobaccoProfile {
  id: string;
  name: string;
  description?: string | null;
  taxBase: string;
  salesTaxEnabled: boolean;
  salesTaxRate: number;
  specialTaxEnabled: boolean;
  specialTaxCalculationType: string;
  specialTaxBase: string;
  specialTaxRate?: number | null;
  specialTaxFixedAmount?: number | string | null; // JOD major per unit
  withheldTaxEnabled: boolean;
  withheldTaxCalculationType: string;
  withheldTaxBase: string;
  withheldTaxAmount?: number | string | null; // JOD major per unit
  withheldTaxRate?: number | null;
  taxIncludedInConsumerPrice?: boolean;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  isActive?: boolean;
}

/** A warehouse row from the ERP `GET /api/v1/warehouses`. */
interface ErpWarehouse {
  id: string;
  code?: string | null;
  name?: string;
  isVan?: boolean;
  isMain?: boolean;
}

/** A receipt row from the ERP `GET /api/v1/receipts` (customer payments feed). */
interface ErpReceipt {
  id: string;
  /**
   * The ERP's own customer id. Always present, unlike the code — which is
   * nullable, and absent on most customers the ERP itself created.
   */
  customerId?: string | null;
  customerCode: string | null;
  amount: number | string; // major units
  note?: string | null;
  createdAt?: string | null;
}

/** One pool the reconciliation will correct, with the unit shape its line needs. */
interface StockCorrection {
  row: {
    storeNumber: string;
    storeName: string;
    itemNumber: string;
    itemName: string | null;
    stockUnitCode: string;
    erpQty: number;
    localQty: number;
    delta: number;
  };
  itemUnitId: string | null;
  unitBaseQty: number;
}

/** What one store's correction moved. */
export interface StockReconcileStore {
  storeNumber: string;
  storeName: string;
  /** The voucher that carries the correction — null on a dry run. */
  voucherNumber: string | null;
  pools: number;
  absQtyCorrected: number;
}

/** A store left alone, and why. Never silent: an uncorrected van still disagrees. */
export interface StockReconcileSkip {
  storeNumber: string;
  poolsDrifted: number;
  reason: string;
}

export interface StockReconcileResult {
  dryRun: boolean;
  checkedAt: string;
  erpRowsFetched: number;
  /** Rows the ERP said existed. Equal to erpRowsFetched, or this refuses to run. */
  erpRowsReported: number;
  poolsCompared: number;
  poolsDrifted: number;
  /** ERP SKUs with no cash-van item — their stock cannot be compared or fixed. */
  unresolvedSkus: number;
  /** ERP warehouses matching no cash-van store, by name. */
  unmatchedWarehouses: string[];
  applied: StockReconcileStore[];
  skipped: StockReconcileSkip[];
}

/** A ledger row from the ERP `GET /api/v1/stock-movements` (the inbound feed). */
interface ErpMovement {
  id: string;
  type: string | null;
  skuCode: string;
  quantityChanged: number | string; // signed: + into the warehouse, − out
  warehouseCode: string;
  reason?: string | null;
  createdAt?: string | null;
  /**
   * The ERP's monotonic movement number — the lossless cursor. Absent from an ERP
   * older than f8cf4ec, in which case the feed stays on the timestamp cursor.
   */
  seq?: number | string | null;
}

/**
 * How far behind its cursor the stock-movement feed re-reads, in ERP `seq` units.
 *
 * `seq` is a bigserial: handed out when a row is INSERTED, visible only when its
 * transaction COMMITS. An ERP invoice that took `seq` 500 and committed after a
 * quick adjustment took 501 was invisible when the hub read 501 — and a plain
 * `seq > 501` would then never return it. So every run starts this far back and
 * lets the `movement` id-map discard what it has already mirrored.
 *
 * Counted org-wide, the window is thousands of ERP movements wide: far longer than
 * any posting stays open. What a long bulk job still slips past it, the nightly
 * reconciliation corrects to the ERP's absolute figure.
 */
const MOVEMENT_SEQ_OVERLAP = parseInt(process.env.ERP_MOVEMENT_SEQ_OVERLAP ?? '2000', 10);

/** Unmirrorable movements retried per store per run — a backlog must not stall the feed. */
const MOVEMENT_RETRY_BATCH = 200;

/** A category row from the ERP `GET /api/v1/categories`. */
interface ErpCategory {
  id: string;
  name: string;
  levelIndex?: number;
  parentId?: string | null;
}

/** One substitute pair from the ERP `GET /api/v1/inventory/item-alternatives`. */
interface ErpItemAlternative {
  originalSkuCode: string;
  alternativeSkuCode: string;
  allowInSales?: boolean;
}

/** A unit row from the ERP `GET /api/v1/units` (deduped master). */
interface ErpUnit {
  name: string;
  multiplier?: number | string;
  isBase?: boolean;
}

/** A customer row from the ERP `GET /api/v1/customers`. */
interface ErpCustomer {
  id: string;
  code: string;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  taxNumber?: string | null;
  creditLimit?: number | string | null; // ERP stores thousandths
  paymentTermsDays?: number | null;      // AR: Net-N terms
  creditHold?: boolean | null;           // AR: hard-stop all credit sales
  priceListId?: string | null;
  priceListName?: string | null;
  allowManualPriceEdit?: boolean | null;
  // Tax exemption, mirrored onto our customer and frozen onto their vouchers.
  isTaxExempt?: boolean | null;
  taxExemptionType?: string | null;      // FULL_EXEMPTION | VAT_EXEMPTION | SPECIAL_APPROVAL
  taxExemptionNumber?: string | null;
  taxExemptionReason?: string | null;
  taxExemptionValidFrom?: string | null; // ISO
  taxExemptionValidTo?: string | null;   // ISO
  /**
   * The salesman the customer belongs to in the ERP, by code. ABSENT on an ERP
   * from before the field existed — which is not the same as null ("nobody"),
   * and customer-salesman-sync.ts depends on telling the two apart.
   */
  salesmanCode?: string | null;
}

/** What one customer pull needs to sync salesmen, loaded once per pull. */
interface SalesmanSyncRun {
  repIdByCode: Map<string, string>;
  codeByRepId: Map<string, string>;
  /** Customers whose VanFlow salesman change has not reached the ERP yet. */
  inFlight: Set<string>;
  applied: number;
  pushed: number;
  unknown: Map<string, number>;
}

/** A per-customer aging row from the ERP `GET /api/v1/ar/aging`. */
interface ErpAgingRow {
  customerId: string;
  customerCode?: string | null;
  totalOpen?: number | null;   // open receivable, major units
  overdue?: number | null;     // past-due portion, major units
}

/** A resolved price row from the ERP `GET /api/v1/prices?customerCode=`. */
interface ErpPrice {
  skuId?: string;
  skuCode: string;
  barcode?: string | null;
  productName?: string;
  price?: number | string; // ERP major units
  currency?: string | null;
  /** PRICE_LIST | CUSTOMER_PRICE | DEFAULT_PRICE */
  priceSource?: string | null;
}

/** A price list from the ERP `GET /api/v1/price-lists`. */
interface ErpPriceList {
  id: string;
  code: string;
  name: string;
  isActive?: boolean;
}

/** `GET /api/v1/price-lists/{id}` → the list + its items. */
/**
 * ISO timestamp or date → the 'YYYY-MM-DD' a `date` column round-trips.
 *
 * The ERP serialises these as full timestamps. Storing one in a `date` column
 * and comparing it back as a string never matches, so every re-sync would see a
 * changed row and rewrite the whole list on every sweep.
 */
/** Split a list into fixed-size chunks, so an IN (...) never grows unbounded. */
function chunked<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/**
 * ERP major units → fils, the unit every amount in this database is kept in.
 *
 * Rounded, not truncated: 12.345 is 12345 fils and must not become 12344 because
 * a float landed a hair below. A missing or unparseable amount is zero — an
 * invoice with no total credits nobody rather than poisoning a sum with NaN.
 */
export function toFils(v: number | string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n * 1000) : 0;
}

/** One row of the ERP's `GET /api/v1/sales-invoices`. Money in major units. */
interface ErpInvoiceDto {
  id: string;
  invoiceNumber?: string | null;
  customerId?: string | null;
  status?: string | null;
  totalAmount?: number | string | null;
  totalTax?: number | string | null;
  amountPaid?: number | string | null;
  issuedAt?: string | null;
  updatedAt?: string | null;
  salesmanName?: string | null;
  /** CASH | CREDIT — which commission rate this invoice earns. */
  paymentType?: string | null;
  /** "VAN_SALES" when cash-van pushed it there; "ERP" when the office raised it. */
  origin?: string | null;
  externalId?: string | null;
  /** The van ORDER this invoice was generated from, by its voucher number. */
  salesOrderExternalRef?: string | null;
}

/** One row of the ERP's `GET /api/v1/customer-prices` — a raw contract price. */
interface ErpCustomerPrice {
  id?: string | null;
  customerId?: string | null;
  customerCode?: string | null;
  skuCode: string;
  barcode?: string | null;
  price: number | string; // ERP major units
  minQty?: number | null;
  maxQty?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  isActive?: boolean | null;
}

/**
 * How long one customer_price run may take before it stops and records where it
 * got to. Five minutes keeps the nightly heavy pull answerable and, more to the
 * point, keeps the manual "sync" button on the dashboard from appearing to hang
 * for ever.
 */
const CUSTOMER_PRICE_BUDGET_MS = 5 * 60 * 1000;

function toDateOnly(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = String(v);
  return s.length >= 10 ? s.slice(0, 10) : null;
}

interface ErpPriceListDetail extends ErpPriceList {
  items?: Array<{
    /** The ERP's price_list_items.id — the identity a mirrored tier keeps. */
    id?: string | null;
    skuCode: string;
    price: number | string; // ERP major units
    /** Quantity band. The ERP prices per band; a list may hold several per SKU. */
    minQty?: number | null;
    maxQty?: number | null;
    /** Validity window, ISO dates. Null on either side means open-ended. */
    startDate?: string | null;
    endDate?: string | null;
    isActive?: boolean | null;
  }>;
}

/** Organization (company) settings from the ERP `GET /api/v1/organization`. */
interface ErpOrg {
  name?: string | null;
  logoUrl?: string | null;
  address?: string | null;
  phone?: string | null;
  taxNumber?: string | null;
  currencyCode?: string | null;
  salesTaxMode?: string | null;
  /** The ERP's "auto-submit to JoFotara" switch. Absent on an older ERP. */
  jofotaraAutoSubmit?: boolean | null;
}

export interface SyncEntityResult {
  entity: string;
  count: number;
  status: 'ok' | 'failed' | 'skipped';
  /** Rows deliberately stepped over so one bad row can't abort the entity. */
  skipped?: number;
  durationMs?: number;
  error?: string;
}

/**
 * How often an entity is worth re-pulling.
 *
 * `fast` is everything the 5-minute sweep can finish in seconds. `heavy` is the
 * per-customer price resolution: the ERP has no bulk endpoint for it, so it costs
 * ONE HTTP round-trip per active customer — 6,263 of them on the largest install,
 * which is minutes of wall-clock and most of the ERP's per-minute request budget.
 * Running that every five minutes is what made "Sync now" time out; it now runs
 * once a night and on demand from its own row button. Price-LIST prices, which is
 * what nearly every customer is actually priced on, still refresh every five
 * minutes via `price_list` — that endpoint returns a whole list's items in one call.
 */
export type SyncTier = 'fast' | 'heavy';

/**
 * What a pull reports back. A bare number is "n rows applied, none skipped" —
 * the shape every pull had before skip-and-continue existed, kept so the pulls
 * that genuinely cannot skip anything stay one-liners.
 */
export type EntityRunOutcome = number | { count: number; skipped?: number };

/** The hour (local) the nightly heavy pull runs. */
const HEAVY_SYNC_HOUR = parseInt(process.env.ERP_HEAVY_SYNC_HOUR ?? '2', 10);
/** How often the nightly scheduler wakes to check whether it is that hour. */
const HEAVY_SYNC_CHECK_MS = 15 * 60 * 1000;

/**
 * Correct every van to the ERP's absolute stock once a night, after the heavy pull.
 *
 * The ERP is the book of record for stock; cash-van's figure is a sum of the
 * movements it has been told about, and a sum can only drift. The feed is now
 * lossless for everything it can see, but a correction to an absolute figure is
 * what guarantees convergence whatever went wrong — and until now it only ran when
 * someone pressed the button. It refuses a short or empty snapshot and leaves alone
 * any store with documents still on their way to the ERP (reconcileStockToErp), so
 * running it unattended is the same operation, at 2 a.m., with nobody selling.
 * ERP_STOCK_RECONCILE_NIGHTLY=off turns it back into a manual one.
 */
const NIGHTLY_STOCK_RECONCILE =
  (process.env.ERP_STOCK_RECONCILE_NIGHTLY ?? 'off').toLowerCase() === 'on';

const STOCK_RECONCILE_EVERY_MIN = Math.max(
  0,
  parseInt(process.env.ERP_STOCK_RECONCILE_EVERY_MIN ?? '0', 10) || 0,
);
const STOCK_RECONCILE_TICK_MS = 60 * 1000;

/**
 * Match the vans to the ERP straight after the ERP says stock changed.
 *
 * The webhook already pulls the ERP's movement feed, but the feed is a running
 * sum and can miss a row — an ERP transfer whose movement never arrived left the
 * van short until someone pressed "Match ERP" on Stock Balances. So a stock
 * webhook now ends with that same reconciliation, unattended: the same refusals
 * (a short or empty snapshot, a store with documents still on their way to the
 * ERP), the same single correcting voucher per store.
 *
 * It reads the ERP's whole stock snapshot, so a burst of changes — a busy ERP
 * posts a movement per invoice line — must not mean a snapshot per change. A
 * stock webhook asks for one; it runs a few seconds after the pull, and never
 * sooner than WEBHOOK_RECONCILE_GAP_MS after the last one. Asks that arrive in
 * between fold into the next run, so the last change is always matched.
 * ERP_STOCK_RECONCILE_ON_WEBHOOK=off turns it off.
 */
const STOCK_RECONCILE_ON_WEBHOOK =
  (process.env.ERP_STOCK_RECONCILE_ON_WEBHOOK ?? 'on').toLowerCase() !== 'off';
const WEBHOOK_RECONCILE_SETTLE_MS = 3000;
const WEBHOOK_RECONCILE_GAP_MS =
  Math.max(5, parseInt(process.env.ERP_STOCK_RECONCILE_WEBHOOK_GAP_SEC ?? '20', 10) || 20) * 1000;

/**
 * Webhook entities that mean an on-hand quantity may have moved. The ERP names
 * the entity it changed; an unnamed ping is treated as stock, because missing a
 * stock change costs a van that oversells and an extra match costs a read.
 */
const STOCK_WEBHOOK_ENTITIES = new Set(['stock', 'sales_invoice', 'warehouse', 'data']);

/**
 * Where one ERP SKU's stock lands in cash-van: an item, and a POOL inside it.
 *
 * The ERP keys stock by `(sku_id, warehouse_id)`; cash-van keys it by
 * `(item_number, stock_unit_code, store_number)`. This is the translation
 * between them (docs/SPEC-per-unit-stock.md §5.1).
 */
interface StockTarget {
  itemNumber: string;
  /** The `item_units` row the SKU is, or null when it IS the base item. */
  itemUnitId: string | null;
  /** '' = the item's base pool; anything else is a variant's own pool. */
  stockUnitCode: string;
  /** Pieces per unit of the resolved unit (1 for the base SKU and every variant). */
  unitBaseQty: number;
}

@Injectable()
export class ErpSyncService {
  private readonly logger = new Logger(ErpSyncService.name);
  private pulling = false;
  private reconciling = false;
  private lastAutoReconcileAt = 0;
  private webhookTimer: ReturnType<typeof setTimeout> | null = null;
  /** A stock webhook arrived since the last pull was scheduled — match after it. */
  private stockMatchWanted = false;
  private webhookReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWebhookReconcileAt = 0;
  /**
   * Entities with a run in flight right now, whether from the sweep or from a
   * per-row button. Two runs of the same entity would race on the same cursor and
   * the same rows, so the second is refused rather than queued — the operator
   * pressing a button twice should be told it is already going, not silently
   * given a duplicate pull.
   */
  private readonly inFlight = new Set<string>();
  /** Set while a whole-catalogue run (sync now / refresh) is in flight. */
  private sweepRunning: 'sync' | 'refresh' | null = null;
  /** Guards the nightly heavy pull against firing twice inside its hour. */
  private lastHeavyRunDay: string | null = null;

  constructor(
    private readonly erp: ErpHttpClient,
    private readonly settings: SettingsService,
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(ItemCart) private readonly items: Repository<ItemCart>,
    @InjectRepository(TobaccoTaxProfile) private readonly tobaccoProfiles: Repository<TobaccoTaxProfile>,
    @InjectRepository(Warehouse) private readonly whs: Repository<Warehouse>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(ItemUnit) private readonly itemUnits: Repository<ItemUnit>,
    @InjectRepository(CustomerPrice) private readonly customerPrices: Repository<CustomerPrice>,
    @InjectRepository(PriceList) private readonly priceLists: Repository<PriceList>,
    @InjectRepository(PriceListItem) private readonly priceListItems: Repository<PriceListItem>,
    @InjectRepository(ProductCategory) private readonly productCategories: Repository<ProductCategory>,
    @InjectRepository(Collection) private readonly collections: Repository<Collection>,
    @InjectRepository(VoucherHeader) private readonly headers: Repository<VoucherHeader>,
    @InjectRepository(VoucherTransaction) private readonly txns: Repository<VoucherTransaction>,
    @InjectRepository(ErpIdMap) private readonly idmap: Repository<ErpIdMap>,
    @InjectRepository(ErpSyncCursor) private readonly cursors: Repository<ErpSyncCursor>,
    @InjectRepository(ErpMovementRetry)
    private readonly movementRetries: Repository<ErpMovementRetry>,
    private readonly vouchers: VouchersService,
    private readonly outbox: ErpOutboxService,
    @InjectRepository(ErpOutbox) private readonly outboxRepo: Repository<ErpOutbox>,
    private readonly events: EventEmitter2,
    // APPENDED, deliberately. The specs in this folder build the service with
    // positional arguments, so inserting a dependency in the middle silently
    // re-points every mock after it.
    @InjectRepository(ErpInvoice) private readonly erpInvoices: Repository<ErpInvoice>,
  ) {}

  /**
   * The item numbers a van store is ALLOWED to hold, per the ERP's per-warehouse
   * allowlist (`sku_warehouses`, exposed at `/api/v1/inventory/allowed-items`).
   * Used to filter a salesman's stock-request picker down to items connected to
   * his own store.
   *
   * Returns an EMPTY set when the ERP is disabled or the van is not mapped to an
   * ERP warehouse — the caller decides what empty means (typically "no allowlist
   * configured → do not restrict", so a mis-config never hides every item). The
   * allowlist is intentionally independent of on-hand quantity: a van may request
   * an item precisely because it holds none yet.
   */
  async allowedItemNumbersForWarehouse(whNumber: string): Promise<Set<string>> {
    if (!whNumber) return new Set();
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return new Set();

    const whMap = await this.idmap.findOne({
      where: { entity: 'warehouse', localId: whNumber },
    });
    if (!whMap?.erpId) return new Set();

    // Page through the allowlist (the endpoint caps pageSize at 100).
    // The ERP allowed-items endpoint pages WITHOUT a stable ORDER BY (and caps
    // pageSize at 100), so one offset pass can return a different row order per
    // request and silently SKIP a SKU at a 100-row boundary — that item then
    // vanishes from the salesman's catalogue even though it IS in sku_warehouses.
    // Re-page and MERGE (dedup by skuId) until we hold every row the endpoint
    // reports (total); each pass returns a different arbitrary slice, so the union
    // converges on the full set. Capped so a genuinely short list still ends.
    const bySkuId = new Map<string, { skuId: string; skuCode: string }>();
    try {
      let reportedTotal = 0;
      // Each sweep uses a DIFFERENT page size on purpose. The ERP's allowed-items
      // query has no ORDER BY, so its LIMIT/OFFSET windows overlap the same way on
      // every request: a row that falls in the gap between page 1 and page 2 at
      // pageSize=100 is skipped on EVERY identical re-page (observed on van 102 —
      // the endpoint reports total=203 but returns the same 200 rows forever, so
      // items 213/270/312 never reached the salesman). Changing the page size moves
      // the boundaries, so a row lost in one sweep's gap sits inside another
      // sweep's window. Stop as soon as we hold every row the endpoint reports.
      for (const pageSize of [100, 97, 89, 79, 71, 61, 53, 47]) {
        for (let page = 1; page <= 500; page++) {
          const res = await this.erp.list<{ skuId: string; skuCode: string }>(
            'inventory/allowed-items',
            { warehouseId: whMap.erpId, page, pageSize },
          );
          if (res.total) reportedTotal = res.total;
          for (const s of res.data) if (s.skuId) bySkuId.set(s.skuId, s);
          if (res.data.length < pageSize) break;
        }
        if (!reportedTotal || bySkuId.size >= reportedTotal) break;
      }
    } catch (e) {
      // The per-warehouse allowlist endpoint is optional/newer on the ERP. If it
      // is missing or erroring, DEGRADE TO "no restriction" — never let it blank a
      // salesman's whole catalogue. Returning empty here means the caller shows the
      // full catalogue (same as an unrestricted van), instead of the request 500ing.
      this.logger.warn(
        `allowed-items for warehouse ${whNumber} failed → showing full catalogue: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
      return new Set();
    }
    const skus = [...bySkuId.values()];
    if (skus.length === 0) return new Set();

    // Map ERP sku uuid → cash-van itemNumber through the id map (authoritative);
    // fall back to the ERP sku code, which matches by the sync convention.
    const erpSkuIds = skus.map((s) => s.skuId).filter(Boolean);
    const maps = erpSkuIds.length
      ? await this.idmap.find({ where: { entity: 'item', erpId: In(erpSkuIds) } })
      : [];
    const byErpId = new Map(maps.map((m) => [m.erpId, m.localId]));

    const out = new Set<string>();
    for (const s of skus) {
      const itemNumber = byErpId.get(s.skuId) ?? s.skuCode;
      if (itemNumber) out.add(itemNumber);
    }
    return out;
  }

  /**
   * The item numbers a SALESMAN may see and handle — across sale, stock request,
   * return, order and item reports — being his VAN store's ERP allowlist
   * (sku_warehouses), mirroring how items are linked to a store on the ERP.
   *
   * Returns an EMPTY set when the caller is not a salesman, has no van assigned, or
   * the van is not linked / the ERP is off. Callers MUST treat empty as "no
   * restriction — show everything", so a manager/admin (no van) sees the full
   * catalogue and a mis-configured van never has its whole catalogue hidden.
   */
  async allowedItemNumbersForUser(userSub: string): Promise<Set<string>> {
    if (!userSub) return new Set();
    const rep = await this.reps.findOne({ where: { userId: userSub } });
    if (!rep?.vanId) return new Set();
    const van = await this.whs.findOne({ where: { id: rep.vanId } });
    if (!van?.whNumber) return new Set();
    return this.allowedItemNumbersForWarehouse(van.whNumber);
  }

  // `onVoucherPosted` used to live here: it listened for `erp.voucher.posted`
  // and called `outbox.enqueue`. That listener ran AFTER the voucher's
  // transaction had committed, so a crash or a redeploy in the gap produced a
  // posted sale that was never queued, with nothing anywhere looking for one.
  //
  // The enqueue now happens inside the voucher's own transaction
  // (`VouchersService.createUnchecked` / `post`, via `enqueueOutboxWithin`), and
  // `ErpOutboxSweepService` is the backstop that proves it. The event still
  // fires for the realtime bridge and the cash-account listener.

  /**
   * Mirror a cash-van salesman's van store into the ERP as a van warehouse
   * (called on rep create). Best-effort + idempotent (ERP dedups on code).
   */
  async pushWarehouse(code: string, name: string, isVan: boolean): Promise<void> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    try {
      const res = await this.erp.post('warehouses', { code, name, isVan }, code);
      if (res.ok) {
        const erpId = (res.data as { data?: { id?: string } } | null)?.data?.id ?? code;
        await this.upsertIdMap('warehouse', erpId, code, code);
      } else {
        this.logger.warn(`pushWarehouse ${code} rejected: ${res.error}`);
      }
    } catch (e) {
      this.logger.warn(`pushWarehouse ${code} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * Per-entity cursor + last-run summary for the dashboard.
   *
   * A row that says `running` while nothing is actually running is a lie the
   * dashboard would show forever — it happens whenever the process is restarted
   * or redeployed mid-sweep, which on this schedule is often. The in-process
   * `inFlight` set is the authority, so reconcile against it on read rather than
   * leaving the operator staring at a spinner for a run that died yesterday.
   */
  async status(): Promise<ErpSyncCursor[]> {
    const rows = await this.cursors.find();
    for (const r of rows) {
      if (r.lastStatus !== 'running' || this.inFlight.has(r.entity)) continue;
      r.lastStatus = 'interrupted';
      r.lastError = r.lastError ?? 'the server restarted mid-sync — run it again';
    }
    return rows;
  }

  /**
   * Seed every stock-movement cursor to "now" so the next pull skips all history.
   * Run this ONCE right after switching the ERP API key to a dedicated integration
   * user: without it, the first pull (cursor still null → full pull) would re-mirror
   * past movements — including cash-van's own pushes that were recorded under the
   * OLD admin key — and double-count stock. Future movements sync normally. Admin only.
   */
  async catchUpMovements(): Promise<{ seeded: string[]; at: string }> {
    const now = new Date();
    const entities = new Set(
      (await this.allStoreCodes()).map((s) => `movements:${s}`),
    );
    // Include any existing movements:* cursors too (e.g. stale/old store codes).
    for (const c of await this.cursors.find()) {
      if (c.entity.startsWith('movements:')) entities.add(c.entity);
    }
    for (const entity of entities) {
      const c =
        (await this.cursors.findOne({ where: { entity } })) ??
        this.cursors.create({ entity });
      c.updatedSince = now;
      c.lastError = null;
      await this.cursors.save(c);
    }
    return { seeded: [...entities], at: now.toISOString() };
  }

  /** Passthrough: list ERP categories (for the item form). [] when ERP off. */
  async listErpCategories(): Promise<unknown[]> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return [];
    const { data } = await this.erp.list('categories');
    return data;
  }

  /** Passthrough: list ERP tax rates (for the item form). [] when ERP off. */
  async listErpTaxRates(): Promise<unknown[]> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return [];
    const { data } = await this.erp.list('tax-rates');
    return data;
  }

  /** Passthrough: list postable ERP GL accounts (for the cash-account link picker). [] when ERP off. */
  async listErpChartOfAccounts(): Promise<unknown[]> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return [];
    const { data } = await this.erp.list('chart-of-accounts');
    return data;
  }

  // ── Live reads from the ERP (money & credit, straight from source) ──────────
  // The ERP is the book of record for balances; these fetch it live rather than
  // recomputing from mirrored data. All return null when the ERP is off or the
  // key/code isn't linked, so callers degrade to "unavailable" cleanly.

  /** True when the ERP integration is enabled and fully configured. */
  private async erpConfigReady(): Promise<boolean> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    return !!(cfg?.enabled && cfg.baseUrl && cfg.apiKey);
  }

  /** A customer's live balance from the ERP, by its ERP id or, failing that, code. */
  async getErpCustomerBalance(
    code: string,
    erpId?: string | null,
  ): Promise<ErpBalance | null> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return null;
    if (!code && !erpId) return null;
    // BY ID WHERE WE HAVE ONE — the same reason as the statement below. An ERP
    // customer's code is optional, this side derives `ERP-<uuid-prefix>` for one
    // that has none, and asking the ERP for a code it has never held answers
    // 404. The customer profile then read "ERP balance unavailable" beside an
    // account whose balance the ERP knows perfectly well.
    const path = erpId
      ? `customers/${encodeURIComponent(erpId)}/balance`
      : `customers/by-code/${encodeURIComponent(code)}/balance`;
    return this.erp.getOne<ErpBalance>(path);
  }

  /**
   * A customer's credit position as the ERP enforces it, for a prospective sale.
   *
   * WHY THIS AND NOT `customers.total_debt`: that column is a mirror, written
   * only when somebody opens this customer's ERP statement. Deciding whether a
   * sale needs a supervisor from a figure that may be days old produces both
   * failures — an approval nobody needed, and a sale waved through as ordinary
   * that the ERP then refuses, leaving it stuck in the outbox.
   *
   * Returns null when the ERP is off, unreachable or does not know the customer.
   * The caller must then fall back to the local mirror and SAY SO, rather than
   * present a stale number as though it were live.
   */
  async getErpCreditState(
    code: string,
    addAmount?: number,
  ): Promise<ErpCreditState | null> {
    if (!(await this.erpConfigReady())) return null;
    if (!code) return null;
    // Resolve the ERP's own id HERE rather than making every caller do it. By
    // id where we have one, for the same reason as the balance above: a code
    // this side derived (`ERP-<uuid-prefix>`) is not a code the ERP ever held,
    // and asking for it answers 404.
    const map = await this.idmap
      .findOne({ where: { entity: 'customer', localId: code } })
      .catch(() => null);
    const erpId = map?.erpId ?? null;
    const base = erpId
      ? `customers/${encodeURIComponent(erpId)}/credit`
      : `customers/by-code/${encodeURIComponent(code)}/credit`;
    const suffix = addAmount && addAmount > 0 ? `?addAmount=${encodeURIComponent(String(addAmount))}` : '';
    try {
      return await this.erp.getOne<ErpCreditState>(`${base}${suffix}`);
    } catch (e) {
      // Not fatal: the approval screen degrades to the local mirror rather than
      // refusing to open. An older ERP has no such route and answers 404.
      this.logger.warn(
        `ERP credit state unavailable for ${erpId ?? code}: ${(e as Error).message}`,
      );
      return null;
    }
  }

  /**
   * One ERP invoice with its lines, read live.
   *
   * The mirror holds invoice HEADERS only — enough to credit a salesman and to
   * total a period, but not enough to answer "what was on it". Rather than
   * mirroring every line of every invoice for the rare occasion someone opens
   * one, the document is fetched from the ERP at the moment it is asked for.
   *
   * Returns null when the ERP is off or does not have it, so the caller can say
   * "not available" instead of failing the screen around it.
   */
  async erpInvoiceDetail(erpId: string): Promise<unknown | null> {
    if (!(await this.erpConfigReady())) return null;
    try {
      return await this.erp.getOne(`sales-invoices/${encodeURIComponent(erpId)}`);
    } catch (e) {
      this.logger.warn(
        `ERP invoice ${erpId} fetch failed: ${e instanceof Error ? e.message : e}`,
      );
      return null;
    }
  }

  /** A customer's live account statement from the ERP (invoices + receipts, running balance). */
  async getErpCustomerStatement(
    code: string,
    range: { from?: string; to?: string } = {},
    erpId?: string | null,
  ): Promise<ErpStatement | null> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return null;
    if (!code && !erpId) return null;
    const qs = new URLSearchParams();
    if (range.from) qs.set('from', range.from);
    if (range.to) qs.set('to', range.to);
    const suffix = qs.toString() ? `?${qs}` : '';
    // BY ID WHERE WE HAVE ONE, because the code often does not exist.
    //
    // An ERP customer's `code` is optional, and one created in the ERP commonly
    // has none — cash-van then derives its own `ERP-<uuid-prefix>` number just to
    // have something to key on. Asking the ERP for a statement under THAT is
    // asking for a code it has never held: it answered 404, this returned null,
    // and the van app showed a shopkeeper "unavailable" instead of their
    // account. The id-map holds the real ERP id for exactly this reason, and the
    // outbox has always used it when pushing.
    const path = erpId
      ? `customers/${encodeURIComponent(erpId)}/statement${suffix}`
      : `customers/by-code/${encodeURIComponent(code)}/statement${suffix}`;
    return this.erp.getOne<ErpStatement>(path);
  }

  /** A GL account's live balance from the ERP, keyed by chart-of-accounts code. */
  async getErpAccountBalance(code: string): Promise<ErpAccountBalance | null> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey || !code) return null;
    return this.erp.getOne<ErpAccountBalance>(
      `accounts/by-code/${encodeURIComponent(code)}/balance`,
    );
  }

  /** A GL account's statement from the ERP, keyed by chart-of-accounts code. */
  async getErpAccountStatement(
    code: string,
    range: { from?: string; to?: string } = {},
  ): Promise<ErpAccountStatement | null> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey || !code) return null;
    const q = new URLSearchParams();
    if (range.from) q.set('from', range.from);
    if (range.to) q.set('to', range.to);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return this.erp.getOne<ErpAccountStatement>(
      `accounts/by-code/${encodeURIComponent(code)}/statement${suffix}`,
    );
  }

  /**
   * Every salesman's sales in a window, as the ERP's Sales Reports counts them,
   * keyed by salesman code (== reps.code). `to` is INCLUSIVE.
   *
   * What sales targets measure while the ERP is connected — see
   * TargetsService. 'off' when the ERP is not connected (targets then count
   * cash-van's own vouchers, as before); 'unavailable' when it is connected but
   * did not answer, so the caller can say the figures are not the ERP's.
   */
  async erpSalesBySalesman(
    from: string,
    to: string,
  ): Promise<Map<string, ErpSalesmanSales> | 'off' | 'unavailable'> {
    if (!(await this.erpConfigReady())) return 'off';
    try {
      const res = await this.erp.getOne<{ salesmen: ErpSalesmanSales[] }>(
        `reports/sales-by-salesman?from=${from}&to=${to}`,
      );
      if (!res || !Array.isArray(res.salesmen)) return 'unavailable';
      return new Map(res.salesmen.filter((s) => s.code).map((s) => [s.code, s]));
    } catch (e) {
      this.logger.warn(`ERP sales by salesman ${from}..${to} failed: ${(e as Error).message}`);
      return 'unavailable';
    }
  }

  // ── Id-resolving wrappers (what controllers call) ───────────────────────────
  // Each returns a small envelope with `source: 'erp' | 'unavailable'` so the UI
  // can label a live figure vs. a gap (ERP off, not linked, or fetch failed)
  // without inferring it from a null.

  /** Live ERP balance for a cash-van customer id (resolves the ERP code). */
  async customerErpBalanceById(customerId: string): Promise<ErpLiveBalance> {
    const customer = await this.customers.findOne({
      where: { id: customerId },
      select: { id: true, customerNumber: true },
    });
    if (!customer?.customerNumber) {
      return { source: 'unavailable', reason: 'unlinked', balance: null };
    }
    if (!(await this.erpConfigReady())) {
      return { source: 'unavailable', reason: 'erp_off', balance: null };
    }
    // The ERP's own id for this customer, where the sync recorded one — which it
    // does for every customer it pulls. Preferred over the code, because a
    // customer the ERP holds no code for is keyed here by a number this side
    // invented and the ERP cannot match.
    const map = await this.idmap.findOne({
      where: { entity: 'customer', localId: customer.customerNumber },
    });
    try {
      const erp = await this.getErpCustomerBalance(
        customer.customerNumber,
        map?.erpId ?? null,
      );
      if (!erp) return { source: 'unavailable', reason: 'not_found', balance: null };
      return { source: 'erp', reason: null, balance: erp.balance, creditLimit: erp.creditLimit };
    } catch {
      return { source: 'unavailable', reason: 'fetch_failed', balance: null };
    }
  }

  /**
   * A salesman's account statement, from the ERP — the only statement of his
   * account there is.
   *
   * His account is the GL account `reps.erp_account_code`. cash-van used to show
   * that account's ERP balance beside a figure of its own (the cash-box custody,
   * built from its own vouchers), and a salesman had two different answers to
   * "what do I owe". Now both the balance and the movements come from the ERP.
   *
   * Same envelope as a customer's: `unavailable` with a reason (unlinked |
   * erp_off | not_found | fetch_failed) so a screen can say why, never a guess.
   */
  async repErpStatementById(
    repId: string,
    range: { from?: string; to?: string } = {},
  ): Promise<ErpAccountStatement | { source: 'unavailable'; reason: string }> {
    const rep = await this.reps.findOne({
      where: { id: repId },
      select: { id: true, erpAccountCode: true },
    });
    if (!rep?.erpAccountCode) return { source: 'unavailable', reason: 'unlinked' };
    if (!(await this.erpConfigReady())) return { source: 'unavailable', reason: 'erp_off' };
    try {
      const erp = await this.getErpAccountStatement(rep.erpAccountCode, range);
      if (!erp) return { source: 'unavailable', reason: 'not_found' };
      return erp;
    } catch {
      return { source: 'unavailable', reason: 'fetch_failed' };
    }
  }

  /** Live ERP statement for a cash-van customer id (resolves the ERP code). */
  async customerErpStatementById(
    customerId: string,
    range: { from?: string; to?: string } = {},
  ): Promise<ErpStatement | { source: 'unavailable'; reason: string }> {
    const customer = await this.customers.findOne({
      where: { id: customerId },
      select: { id: true, customerNumber: true },
    });
    if (!customer?.customerNumber) return { source: 'unavailable', reason: 'unlinked' };
    if (!(await this.erpConfigReady())) return { source: 'unavailable', reason: 'erp_off' };
    // The ERP's own id for this customer, where the sync recorded one. Preferred
    // over the code — see getErpCustomerStatement.
    const map = await this.idmap.findOne({
      where: { entity: 'customer', localId: customer.customerNumber },
    });
    try {
      const erp = await this.getErpCustomerStatement(
        customer.customerNumber,
        range,
        map?.erpId ?? null,
      );
      if (!erp) return { source: 'unavailable', reason: 'not_found' };
      // Reading the statement is also the freshest reading of the balance we will
      // get, so keep it rather than throw it away — see mirrorStatementBalance.
      await this.mirrorStatementBalance(customer.id, erp, range);
      return erp;
    } catch {
      return { source: 'unavailable', reason: 'fetch_failed' };
    }
  }

  /**
   * Write a just-fetched ERP closing balance onto `customers.total_debt`.
   *
   * WHY, AND WHY IT IS SAFE TO DO ON A READ
   *
   * `pullCustomerBalances()` already mirrors the ERP's AR aging onto this column,
   * but it runs on an interval over the whole book. A rep opening one customer's
   * statement has just paid for the freshest possible reading of exactly that
   * customer, and dropping it means the board beside the statement — and every
   * handset that syncs next — keeps showing a figure the statement already
   * contradicts. So the read updates it, and the dashboard and the vans converge
   * on what the ERP just said instead of waiting out the interval.
   *
   * ONLY WHEN THE WINDOW ENDS AT THE PRESENT.
   *
   * A closing balance is the balance ON THE LAST DAY OF ITS WINDOW. A rep browsing
   * last month's statement would otherwise write last month's figure over the live
   * one, and it would then flow to every handset on the next catalogue refresh —
   * turning an idle look at history into a fleet-wide wrong number. An open-ended
   * window, or one running to today or later, is the only case where the closing
   * balance IS the current balance.
   *
   * Best-effort: a statement that displayed correctly must never fail because the
   * mirror could not be written.
   */
  private async mirrorStatementBalance(
    customerId: string,
    erp: ErpStatement,
    range: { from?: string; to?: string },
  ): Promise<void> {
    const to = range.to ?? erp.to ?? null;
    if (!this.windowEndsNow(to)) return;
    if (!Number.isFinite(erp.closingBalance)) return;
    try {
      // The ERP's closing balance, plus whatever cash-van has moved that the ERP
      // has not posted yet — see unposted-debt.ts. Writing the bare figure here
      // undid a receipt the rep had just taken, the moment anyone looked at the
      // statement, and the handset then refused his next credit sale.
      const unposted = await unpostedDebtByCustomer(this.dataSource, [customerId]);
      await this.customers.update(
        { id: customerId },
        // total_credit is never written by anything and stays 0, so the handset's
        // `totalDebt - totalCredit` is exactly this figure. Writing the net closing
        // balance into total_debt therefore lands whole rather than half.
        { totalDebt: withUnposted(erp.closingBalance, unposted.get(customerId)) },
      );
    } catch (e) {
      this.logger.warn(
        `statement balance mirror failed for ${customerId}: ${(e as Error).message}`,
      );
    }
  }

  /**
   * True when a statement window runs to the present, so its closing balance is
   * the customer's balance right now.
   *
   * Dates are compared as `YYYY-MM-DD` strings, which sort correctly and sidestep
   * the timezone question: the handset sends its own local day, the server keeps
   * its own, and a one-day disagreement at a midnight boundary can only make this
   * skip a mirror it could have done — never write a stale figure.
   */
  private windowEndsNow(to: string | null): boolean {
    if (!to) return true; // open-ended: everything up to now
    const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local
    return to.slice(0, 10) >= today;
  }

  /** Live ERP balance for a rep id — the rep's linked "cash with salesman" GL account. */
  async repErpBalanceById(repId: string): Promise<ErpLiveBalance> {
    const rep = await this.reps.findOne({
      where: { id: repId },
      select: { id: true, erpAccountCode: true },
    });
    if (!rep?.erpAccountCode) return { source: 'unavailable', reason: 'unlinked', balance: null };
    if (!(await this.erpConfigReady())) {
      return { source: 'unavailable', reason: 'erp_off', balance: null };
    }
    try {
      const erp = await this.getErpAccountBalance(rep.erpAccountCode);
      if (!erp) return { source: 'unavailable', reason: 'not_found', balance: null };
      return {
        source: 'erp', reason: null, balance: erp.balance,
        accountCode: erp.accountCode, accountName: erp.accountName,
      };
    } catch {
      return { source: 'unavailable', reason: 'fetch_failed', balance: null };
    }
  }

  // ── Create-mirror (dashboard → ERP), event-driven to avoid module cycles ──

  @OnEvent('erp.customer.created')
  onCustomerCreated(p: {
    code: string;
    name: string;
    phone?: string | null;
    email?: string | null;
    taxNumber?: string | null;
    creditLimit?: number | null;
    repId?: string | null;
  }): Promise<void> {
    return this.pushCustomer(p.code, p.name, {
      phone: p.phone ?? undefined,
      email: p.email ?? undefined,
      taxNumber: p.taxNumber ?? undefined,
      creditLimit: p.creditLimit ?? undefined,
      repId: p.repId ?? null,
    });
  }

  /**
   * The ERP salesman code for a rep — his own code, the same identity his van
   * warehouse and every one of his receipts carry. Null when there is no rep or
   * he has no code, and the customer then goes to the ERP unassigned.
   */
  private async repCodeOf(repId: string | null | undefined): Promise<string | null> {
    if (!repId) return null;
    const rep = await this.reps.findOne({ where: { id: repId }, select: { id: true, code: true } });
    return rep?.code?.trim() || null;
  }

  /** A cash-van customer EDIT → PATCH the mapped ERP customer (or create if unmapped). */
  @OnEvent('erp.customer.updated')
  async onCustomerUpdated(p: {
    code: string;
    name: string;
    phone?: string | null;
    email?: string | null;
    taxNumber?: string | null;
    creditLimit?: number | null;
    repId?: string | null;
  }): Promise<void> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    const map = await this.idmap.findOne({ where: { entity: 'customer', localId: p.code } });
    if (!map?.erpId) {
      // Not mirrored yet → create it (push handles id-map). A CREATE, so it
      // carries the rep like any other. The PATCH below deliberately does
      // not: the ERP can now assign salesmen itself, and every van-side edit
      // of a phone number would otherwise overwrite that choice.
      return this.pushCustomer(p.code, p.name, {
        phone: p.phone ?? undefined,
        email: p.email ?? undefined,
        taxNumber: p.taxNumber ?? undefined,
        creditLimit: p.creditLimit ?? undefined,
        repId: p.repId ?? null,
      });
    }
    try {
      // Built field by field, for the same reason as the organization patch
      // above: undefined does not survive JSON, so sending the whole shape
      // unconditionally can produce an empty body and a VALIDATION_ERROR.
      //
      // `null` is kept, and is NOT the same as undefined here — it is how a
      // phone number or a tax number gets cleared, and the ERP accepts it.
      const body: Record<string, unknown> = {
        ...(p.name !== undefined ? { name: p.name } : {}),
        ...(p.phone !== undefined ? { phone: p.phone } : {}),
        ...(p.email !== undefined ? { email: p.email } : {}),
        ...(p.taxNumber !== undefined ? { taxNumber: p.taxNumber } : {}),
        ...(p.creditLimit != null ? { creditLimit: p.creditLimit } : {}),
      };
      if (Object.keys(body).length === 0) return;
      await this.erp.patch(`customers/${map.erpId}`, body);
    } catch (e) {
      this.logger.warn(`pushCustomerUpdate ${p.code} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  @OnEvent('erp.customer.area')
  async onCustomerArea(p: { customerIds: string[] }): Promise<void> {
    if (!p.customerIds?.length) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return;
    const rows: Array<{ customer_number: string }> = await this.dataSource.query(
      `SELECT customer_number FROM customers WHERE id = ANY($1::uuid[]) AND customer_number IS NOT NULL`,
      [p.customerIds],
    );
    for (const r of rows) await this.outbox.requeueLatest('CUSTOMER_AREA', r.customer_number);
  }

  /**
   * A customer's salesman changed in VanFlow — reassigned, picked up from its
   * area, bulk-assigned. Queued per customer; the outbox sends them in batches.
   * The ERP pull setting a salesman FROM the ERP does not emit this.
   */
  @OnEvent('erp.customer.salesman')
  async onCustomerSalesman(p: { customerIds: string[] }): Promise<void> {
    if (!p.customerIds?.length) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return;
    const rows: Array<{ customer_number: string }> = await this.dataSource.query(
      `SELECT customer_number FROM customers WHERE id = ANY($1::uuid[]) AND customer_number IS NOT NULL`,
      [p.customerIds],
    );
    for (const r of rows) await this.outbox.requeueLatest('CUSTOMER_SALESMAN', r.customer_number);
  }

  @OnEvent('erp.item.created')
  onItemCreated(p: {
    itemNumber: string;
    name: string;
    priceFils: number;
    costFils?: number;
    erpCategoryId?: string | null;
    erpTaxRateId?: string | null;
  }): Promise<void> {
    return this.pushItem(p.itemNumber, p.name, p.priceFils, p.costFils ?? 0, {
      categoryId: p.erpCategoryId ?? undefined,
      taxRateId: p.erpTaxRateId ?? undefined,
    });
  }

  /** A confirmed collection → an ERP customer receipt (best-effort, ERP off = no-op). */
  @OnEvent('erp.collection.confirmed')
  async onCollectionConfirmed(p: { collectionId: string }): Promise<void> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return;
    // Always auto-push. A collection is not inside a voucher transaction, so it
    // stays on the best-effort enqueue and is covered by the sweep.
    await this.outbox.enqueue('PAYMENT', p.collectionId);
  }

  // ── Manual export (used when directExport is OFF) ─────────────────────────

  /**
   * Pending manual-export queue: posted vouchers (SALE/RETURN/ORDER/TRANSFER/IN/OUT)
   * + confirmed collections that have NOT yet been queued/pushed to the ERP (no
   * `erp_outbox` row). Items/base-data are never here. Empty when ERP is off.
   */
  async listPendingExports(): Promise<{
    vouchers: Array<{
      voucherNumber: string;
      transKind: string;
      customerNumber: string | null;
      userCode: string;
      netTotal: string;
      inDate: Date;
    }>;
    collections: Array<{
      id: string;
      collectionNumber: string | null;
      amount: number;
      method: string;
      collectedAt: Date;
      /**
       * Cheques the ERP cannot register yet, and what each lacks. Present only
       * when non-empty: the dashboard offers "Complete cheque" instead of an
       * Export button that can only fail.
       */
      chequeGaps?: ChequeGap[];
    }>;
    /**
     * Customers created in the van or the dashboard that have not reached the
     * ERP — queued because it was unreachable or rejected them. Surfaced here so
     * an unexported customer is visible instead of silently missing.
     */
    customers: Array<{
      customerNumber: string;
      name: string;
      status: string;
      attempts: number;
      error: string | null;
    }>;
  }> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return { vouchers: [], collections: [], customers: [] };

    const kinds = Object.keys(OUTBOX_KIND_BY_TRANS);
    const vouchers = await this.headers
      .createQueryBuilder('vh')
      .where('vh.isPosted = true')
      .andWhere('vh.transKind IN (:...kinds)', { kinds })
      .andWhere("vh.voucherNumber NOT LIKE 'ERP-%'")
      .andWhere('NOT EXISTS (SELECT 1 FROM erp_outbox o WHERE o.ref = vh.voucher_number)')
      .orderBy('vh.inDate', 'DESC')
      .take(500)
      .getMany();

    const collections = await this.collections
      .createQueryBuilder('c')
      .where("c.status = 'confirmed'")
      .andWhere(
        "NOT EXISTS (SELECT 1 FROM erp_outbox o WHERE o.ref = c.id::text AND o.kind = 'PAYMENT')",
      )
      // A receipt mirrored IN from the ERP is confirmed too. Offering it for
      // export would hand the ERP its own receipt back as a new one.
      .andWhere(
        "NOT EXISTS (SELECT 1 FROM erp_id_map m WHERE m.entity = 'receipt' AND m.local_id = c.id::text)",
      )
      .orderBy('c.collectedAt', 'DESC')
      .take(500)
      .getMany();

    // Customers that never reached the ERP. Unlike vouchers and collections —
    // which are found by their ABSENCE from the outbox — a customer is queued at
    // the moment the push fails, so the pending ones are the outbox rows that
    // have not posted yet.
    const pendingCustomers = await this.outboxRepo.find({
      where: [
        { kind: 'CUSTOMER', status: 'pending' },
        { kind: 'CUSTOMER', status: 'failed' },
        { kind: 'CUSTOMER', status: 'dead_letter' },
      ],
      order: { createdAt: 'DESC' },
      take: 500,
    });
    const customerNameByNumber = new Map(
      (
        await this.customers.find({
          where: { customerNumber: In(pendingCustomers.map((r) => r.ref)) },
        })
      ).map((c) => [c.customerNumber, c.nameAr || c.customerName || c.customerNumber]),
    );

    const gapsByCollection = await this.chequeGapsFor(
      collections.filter((c) => c.method === 'cheque').map((c) => c.id),
    );

    return {
      vouchers: vouchers.map((v) => ({
        voucherNumber: v.voucherNumber,
        transKind: v.transKind,
        customerNumber: v.customerNumber ?? null,
        userCode: v.userCode,
        netTotal: v.netTotal,
        inDate: v.inDate,
      })),
      collections: collections.map((c) => ({
        id: c.id,
        collectionNumber: c.collectionNumber ?? null,
        amount: c.amount,
        method: c.method,
        collectedAt: c.collectedAt,
        ...(gapsByCollection.get(c.id)?.length ? { chequeGaps: gapsByCollection.get(c.id) } : {}),
      })),
      customers: pendingCustomers.map((r) => ({
        customerNumber: r.ref,
        name: customerNameByNumber.get(r.ref) ?? r.ref,
        status: r.status,
        attempts: r.attempts,
        error: r.error ?? null,
      })),
    };
  }

  /** Manually queue ONE posted voucher for ERP export. */
  async exportVoucher(voucherNumber: string): Promise<{ queued: boolean }> {
    const h = await this.headers.findOne({ where: { voucherNumber } });
    if (!h) throw new NotFoundException(`Voucher ${voucherNumber} not found`);
    if (!h.isPosted) throw new BadRequestException('Only posted vouchers can be exported');
    if (voucherNumber.startsWith('ERP-')) {
      throw new BadRequestException('This voucher was mirrored from the ERP');
    }
    const kind = OUTBOX_KIND_BY_TRANS[h.transKind];
    if (!kind) throw new BadRequestException(`Voucher kind ${h.transKind} is not exportable`);
    await this.outbox.enqueue(kind, voucherNumber);
    return { queued: true };
  }

  /**
   * Every cheque gap on the given collections, keyed by collection id — one
   * query however many collections, since the pending list asks about up to 500.
   */
  private async chequeGapsFor(collectionIds: string[]): Promise<Map<string, ChequeGap[]>> {
    const out = new Map<string, ChequeGap[]>();
    if (!collectionIds.length) return out;
    const rows = await this.dataSource.getRepository(Cheque).find({
      where: { collectionId: In(collectionIds) },
      select: { id: true, collectionId: true, chequeNumber: true, dueDate: true },
    });
    const byCol = new Map<string, Cheque[]>();
    for (const r of rows) byCol.set(r.collectionId, [...(byCol.get(r.collectionId) ?? []), r]);
    for (const [colId, cheques] of byCol) {
      const gaps = chequeGaps(cheques);
      if (gaps.length) out.set(colId, gaps);
    }
    return out;
  }

  /**
   * Manually queue ONE confirmed collection for ERP export.
   *
   * A cheque the ERP cannot identify is refused HERE, before it is queued.
   * Queueing it only postponed the same refusal to the next drain, where it
   * surfaced as a dead-letter line an office user had to decode into "go and
   * find the paper cheque". Refused now, with a code and the cheques' ids, the
   * dashboard opens the form to complete them on the spot.
   */
  async exportCollection(id: string): Promise<{ queued: boolean }> {
    const c = await this.collections.findOne({ where: { id } });
    if (!c) throw new NotFoundException(`Collection ${id} not found`);
    if (c.status !== 'confirmed') {
      throw new BadRequestException('Only confirmed collections can be exported');
    }
    if (c.method === 'cheque') {
      const gaps = (await this.chequeGapsFor([id])).get(id) ?? [];
      if (gaps.length) {
        const missing = [...new Set(gaps.flatMap((g) => g.missing))];
        throw new BadRequestException({
          code: 'cheque_details_missing',
          message:
            `Cheque collection ${c.collectionNumber ?? id} is missing its ` +
            `${describeMissing(missing)}. Complete the cheque, and it is sent to the ERP.`,
          collectionId: id,
          collectionNumber: c.collectionNumber ?? null,
          chequeGaps: gaps,
        });
      }
    }
    await this.outbox.enqueue('PAYMENT', id);
    return { queued: true };
  }

  /** Queue ALL pending vouchers + collections for export. */
  async exportAllPending(): Promise<{
    vouchers: number;
    collections: number;
    customers: number;
    /** Cheque collections held back until their details are completed. */
    chequesIncomplete: number;
  }> {
    const pending = await this.listPendingExports();
    for (const v of pending.vouchers) {
      const kind = OUTBOX_KIND_BY_TRANS[v.transKind];
      if (kind) await this.outbox.enqueue(kind, v.voucherNumber);
    }
    // Skipped, not queued: a cheque with no due date would only dead-letter on
    // the next drain. It stays in the pending list, flagged, until completed.
    let chequesIncomplete = 0;
    for (const c of pending.collections) {
      if (c.chequeGaps?.length) { chequesIncomplete++; continue; }
      await this.outbox.enqueue('PAYMENT', c.id);
    }
    // Customers are ALREADY queued — pushCustomer enqueues them the moment the
    // ERP refuses or is unreachable. They need draining, not re-enqueuing. Run
    // it here so the dashboard button exports them now instead of leaving the
    // user to wait for the next scheduled drain.
    await this.outbox.drain().catch(() => undefined);
    return {
      vouchers: pending.vouchers.length,
      // What was actually queued — a count that included the held-back cheques
      // would tell the office they had gone when they had not.
      collections: pending.collections.length - chequesIncomplete,
      customers: pending.customers.length,
      chequesIncomplete,
    };
  }

  /** Mirror cash-van company name + tax mode into the ERP org settings. */
  @OnEvent('erp.settings.updated')
  async onSettingsUpdated(p: {
    name: string;
    salesTaxMode: string;
    logoUrl?: string | null;
    address?: string | null;
    phone?: string | null;
    taxNumber?: string | null;
  }): Promise<void> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    try {
      const body: Record<string, unknown> = {
        // Only when there is one. `JSON.stringify` drops an undefined value, so
        // `{ name: undefined }` leaves here as `{}` — and the ERP answers that
        // with VALIDATION_ERROR: No updatable fields provided. A settings save
        // that changed nothing it mirrors should be silent, not an error in the
        // log every time.
        ...(p.name ? { name: p.name } : {}),
        // Tax mode is ERP-MASTERED: the ERP is the source of truth and the
        // dashboard PULLS it (pullOrganization → applyErpOrg). We deliberately do
        // NOT push salesTaxMode back, so the app/dashboard/ERP can never disagree.
        ...(p.logoUrl !== undefined ? { logoUrl: p.logoUrl } : {}),
        ...(p.address !== undefined ? { address: p.address } : {}),
        ...(p.phone !== undefined ? { phone: p.phone } : {}),
        ...(p.taxNumber !== undefined ? { taxNumber: p.taxNumber } : {}),
      };
      // Nothing to say: say nothing. A PATCH with an empty body is a round trip
      // that can only fail.
      if (Object.keys(body).length === 0) return;
      await this.erp.patch('organization', body);
    } catch (e) {
      this.logger.warn(`pushOrganization failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** On ERP (re)connect, pull company info from the ERP organization right away. */
  @OnEvent('erp.connected')
  async onErpConnected(): Promise<void> {
    try {
      await this.pullOrganization();
    } catch (e) {
      this.logger.warn(`on-connect org pull failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Pull ERP org settings → cash-van company name + tax mode. */
  private async pullOrganization(): Promise<number> {
    const org = await this.erp.getOne<ErpOrg>('organization');
    if (!org) return 0;
    await this.settings.applyErpOrg({
      name: org.name ?? null,
      salesTaxMode: org.salesTaxMode ?? null,
      logoUrl: org.logoUrl ?? null,
      address: org.address ?? null,
      phone: org.phone ?? null,
      taxNumber: org.taxNumber ?? null,
      jofotaraAutoSubmit: org.jofotaraAutoSubmit ?? null,
    });
    return 1;
  }

  /** Mirror a cash-van customer into the ERP (idempotent on code). */
  async pushCustomer(
    code: string,
    name: string,
    extra: {
      phone?: string;
      email?: string;
      taxNumber?: string;
      creditLimit?: number;
      /** The rep the customer belongs to; sent as the ERP `salesmanCode`. */
      repId?: string | null;
    } = {},
  ): Promise<void> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    try {
      const res = await this.erp.post(
        'customers',
        erpCustomerBody({
          code,
          name,
          phone: extra.phone,
          email: extra.email,
          taxNumber: extra.taxNumber,
          creditLimit: extra.creditLimit, // JOD major; ERP ×1000
          repCode: await this.repCodeOf(extra.repId),
        }),
        code,
      );
      if (res.ok) {
        const erpId = (res.data as { data?: { id?: string } } | null)?.data?.id ?? code;
        await this.upsertIdMap('customer', erpId, code, code);
        // The ERP created the customer but could not assign him — a rep whose
        // code is missing from its salesmen list. Not a failure, and not worth
        // a retry that would change nothing; said where it will be looked for.
        for (const w of erpWarnings(res.data)) this.logger.warn(`pushCustomer ${code}: ${w}`);
      } else {
        // Rejected (validation, auth, 5xx) — queue it. The push used to stop
        // here with a log line nobody reads, and the customer was never exported.
        this.logger.warn(`pushCustomer ${code} rejected, queued: ${res.error}`);
        await this.outbox.enqueue('CUSTOMER', code);
      }
    } catch (e) {
      // The ERP is unreachable — the case this exists for. The customer is
      // already saved locally; queue the export so it leaves as soon as the ERP
      // is back, either on the next drain or from the dashboard's Export button.
      this.logger.warn(
        `pushCustomer ${code} failed, queued: ${e instanceof Error ? e.message : e}`,
      );
      await this.outbox.enqueue('CUSTOMER', code);
    }
  }

  /** Mirror a cash-van item into the ERP as a product+base SKU (idempotent on code). */
  async pushItem(
    itemNumber: string,
    name: string,
    priceFils: number,
    costFils = 0,
    erp: { categoryId?: string; taxRateId?: string } = {},
  ): Promise<void> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    // Per-item ERP category/tax (chosen on the form) win; fall back to the defaults.
    const categoryId = erp.categoryId || cfg.defaultCategoryId;
    const taxRateId = erp.taxRateId || cfg.defaultTaxRateId;
    if (!categoryId || !taxRateId) {
      this.logger.warn(`pushItem ${itemNumber} skipped: no ERP category/tax (per-item or default)`);
      return;
    }
    try {
      const res = await this.erp.post(
        'products',
        {
          code: itemNumber,
          name,
          categoryId,
          taxRateId,
          unitCost: costFils / 1000, // product-level cost (fils → major)
          sellingPrice: priceFils / 1000, // product-level price (fils → major)
          // The base SKU carries its OWN price/cost (that's what /skus exposes).
          baseUnit: {
            name: 'Each',
            sku: itemNumber,
            unitCost: costFils / 1000,
            sellingPrice: priceFils / 1000,
          },
        },
        itemNumber,
      );
      if (res.ok) {
        const erpId = (res.data as { data?: { id?: string } } | null)?.data?.id ?? itemNumber;
        await this.upsertIdMap('item', erpId, itemNumber, itemNumber);
      } else {
        this.logger.warn(`pushItem ${itemNumber} rejected: ${res.error}`);
      }
    } catch (e) {
      this.logger.warn(`pushItem ${itemNumber} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  /**
   * SAFETY-NET inbound pull every 5 min when ERP mode is on. The fast path is
   * the ERP webhook (`triggerWebhookSync`) which fires an immediate pull the
   * moment ERP data changes; this slow poll only reconciles anything a missed
   * webhook would have dropped. (Outbound is automatic via events + the outbox
   * drain.) Guarded against overlap with itself and a manual sync.
   */
  @Interval(PULL_INTERVAL_MS)
  async scheduledPull(): Promise<void> {
    if (this.pulling) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    this.pulling = true;
    try {
      await this.syncNow();
    } catch (e) {
      this.logger.warn(`scheduled ERP pull failed: ${e instanceof Error ? e.message : e}`);
    } finally {
      this.pulling = false;
    }
  }

  /**
   * Fast-path entry for the ERP webhook: schedule an immediate inbound pull,
   * debounced so a burst of ERP changes (e.g. a transfer = 2 movements, or a
   * multi-line save) coalesces into ONE sync. Fire-and-forget — the webhook
   * returns 200 right away; the pull runs ~1s later, after the ERP transaction
   * has committed.
   */
  triggerWebhookSync(entity?: string): void {
    if (STOCK_RECONCILE_ON_WEBHOOK && (!entity || STOCK_WEBHOOK_ENTITIES.has(entity))) {
      this.stockMatchWanted = true;
    }
    this.armWebhookPull();
  }

  private armWebhookPull(): void {
    if (this.webhookTimer) return; // a sync is already scheduled within the window
    this.webhookTimer = setTimeout(() => {
      this.webhookTimer = null;
      if (this.pulling) {
        // A sync is mid-flight; reschedule so changes after it still get pulled.
        this.armWebhookPull();
        return;
      }
      const match = this.stockMatchWanted;
      this.stockMatchWanted = false;
      void this.scheduledPull().then(() => {
        if (match) this.scheduleWebhookReconcile();
      });
    }, 1000);
    this.webhookTimer.unref?.();
  }

  /**
   * Run "Match ERP" once the pull has landed — see STOCK_RECONCILE_ON_WEBHOOK.
   * One timer: a request while one is pending is already covered by it.
   */
  private scheduleWebhookReconcile(): void {
    if (this.webhookReconcileTimer) return;
    const wait = Math.max(
      WEBHOOK_RECONCILE_SETTLE_MS,
      this.lastWebhookReconcileAt + WEBHOOK_RECONCILE_GAP_MS - Date.now(),
    );
    this.webhookReconcileTimer = setTimeout(() => {
      this.webhookReconcileTimer = null;
      void this.runWebhookReconcile();
    }, wait);
    this.webhookReconcileTimer.unref?.();
  }

  private async runWebhookReconcile(): Promise<void> {
    // Someone pressed the button, or a pull is mid-flight: let it finish, then
    // match — the change that asked for this must still be matched.
    if (this.reconciling || this.pulling) {
      this.scheduleWebhookReconcile();
      return;
    }
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    this.lastWebhookReconcileAt = Date.now();
    await this.runStockReconcile();
  }

  /**
   * Every catalogue entity that can be pulled on its own, in dependency order.
   *
   * Order matters and is the same order the sweep uses: units and tobacco
   * profiles are referenced while mirroring items, items are referenced while
   * mirroring price lists, and customers must exist before their prices. Running
   * one alone from its row button therefore assumes the ones above it have run at
   * least once — which is true of any install that has ever synced.
   *
   * `movements:<store>` is NOT here: it is one entity per warehouse and the set
   * changes as warehouses come and go, so it is enumerated dynamically.
   */
  private catalogEntities(): Array<{
    entity: string;
    tier: SyncTier;
    run: () => Promise<EntityRunOutcome>;
  }> {
    return [
      { entity: 'organization',    tier: 'fast',  run: () => this.pullOrganization() },
      { entity: 'warehouse',       tier: 'fast',  run: () => this.pullWarehouses() },
      { entity: 'category',        tier: 'fast',  run: () => this.pullCategories() },
      { entity: 'unit',            tier: 'fast',  run: () => this.pullUnits() },
      { entity: 'tobacco_profile', tier: 'fast',  run: () => this.pullTobaccoProfiles() },
      { entity: 'item',            tier: 'fast',  run: () => this.pullItems() },
      { entity: 'item_alternative', tier: 'fast', run: () => this.pullItemAlternatives() },
      { entity: 'customer',        tier: 'fast',  run: () => this.pullCustomers() },
      { entity: 'price_list',      tier: 'fast',  run: () => this.pullPriceLists() },
      { entity: 'customer_price',  tier: 'heavy', run: () => this.pullCustomerPrices() },
      { entity: 'erp_invoice',     tier: 'fast',  run: () => this.pullErpInvoices() },
      { entity: 'receipts',        tier: 'fast',  run: () => this.pullReceipts() },
    ];
  }

  /** Resolve one entity name (incl. `movements:<store>`) to its runner. */
  /**
   * Pulls that live in other modules (the delivery-run mirror) but keep a row
   * in the same cursor table. Registering them lets the dashboard's per-row
   * "run" button start them like any other entity, instead of a 404. They are
   * NOT part of the sweep: each schedules itself.
   */
  private readonly extraRunners = new Map<
    string,
    { entity: string; tier: SyncTier; run: () => Promise<EntityRunOutcome> }
  >();

  registerRunner(entity: string, tier: SyncTier, run: () => Promise<EntityRunOutcome>): void {
    this.extraRunners.set(entity, { entity, tier, run });
  }

  private runnerFor(
    entity: string,
  ): { entity: string; tier: SyncTier; run: () => Promise<EntityRunOutcome> } | null {
    const known = this.catalogEntities().find((e) => e.entity === entity);
    if (known) return known;
    const extra = this.extraRunners.get(entity);
    if (extra) return extra;
    if (entity.startsWith('movements:')) {
      const store = entity.slice('movements:'.length);
      if (!store) return null;
      return { entity, tier: 'fast', run: () => this.pullMovementsForStore(store) };
    }
    return null;
  }

  /** The entity names the dashboard may ask for by name, for validation + the UI. */
  async syncableEntities(): Promise<Array<{ entity: string; tier: SyncTier }>> {
    const stores = await this.erpStoreCodes().catch(() => [] as string[]);
    return [
      ...this.catalogEntities().map((e) => ({ entity: e.entity, tier: e.tier })),
      ...[...this.extraRunners.values()].map((e) => ({ entity: e.entity, tier: e.tier })),
      ...stores.map((s) => ({ entity: `movements:${s}`, tier: 'fast' as SyncTier })),
    ];
  }

  // ── Kick-off (non-blocking) ────────────────────────────────────────────────
  //
  // A full sweep is minutes of work. Holding the HTTP request open for it meant
  // the browser, and then the reverse proxy, timed out long before the sweep
  // finished — the operator saw a failure on a sync that was in fact still
  // running, and pressing the button again piled a second sweep on the first.
  // The three `start*` methods return the moment the work is ACCEPTED; progress
  // is read from `status()`, which the dashboard already polls every 15s.

  /** Start a full inbound sweep in the background. Returns at once. */
  async startFullSync(): Promise<{ started: boolean; reason?: string }> {
    return this.startSweep('sync');
  }

  /** Start a full master-data refresh in the background. Returns at once. */
  async startRefresh(): Promise<{ started: boolean; reason?: string }> {
    return this.startSweep('refresh');
  }

  private async startSweep(
    mode: 'sync' | 'refresh',
  ): Promise<{ started: boolean; reason?: string }> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return { started: false, reason: 'ERP mode is off' };
    if (!cfg.baseUrl || !cfg.apiKey) {
      return { started: false, reason: 'ERP base URL or API key is not set' };
    }
    if (this.sweepRunning) {
      return { started: false, reason: `a ${this.sweepRunning} is already running` };
    }
    this.sweepRunning = mode;
    // Deliberately not awaited: this is the whole point of the endpoint.
    void (mode === 'sync' ? this.syncNow() : this.refreshAll())
      .catch((e) =>
        this.logger.warn(`ERP ${mode} failed: ${e instanceof Error ? e.message : e}`),
      )
      .finally(() => {
        this.sweepRunning = null;
      });
    return { started: true };
  }

  /**
   * Re-run ONE entity on its own — the per-row button in Settings → ERP.
   *
   * This is the answer to a sweep in which one entity failed: before it, a single
   * failed `item` meant re-running the whole catalogue (minutes) to retry a step
   * that takes five seconds, and the retry dragged the failing customer-price pull
   * along with it. Runs in the background for the same reason a sweep does.
   */
  async startEntity(entity: string): Promise<{ started: boolean; reason?: string }> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return { started: false, reason: 'ERP mode is off' };
    if (!cfg.baseUrl || !cfg.apiKey) {
      return { started: false, reason: 'ERP base URL or API key is not set' };
    }
    const runner = this.runnerFor(entity);
    if (!runner) throw new NotFoundException(`Unknown sync entity '${entity}'`);
    if (this.inFlight.has(entity)) {
      return { started: false, reason: `${entity} is already running` };
    }
    void this.runEntity(runner.entity, runner.run).catch(() => undefined);
    return { started: true };
  }

  /** True while any sweep or single-entity run is in flight (drives the UI spinner). */
  syncActivity(): { sweep: 'sync' | 'refresh' | null; entities: string[] } {
    return { sweep: this.sweepRunning, entities: [...this.inFlight] };
  }

  // ── The runs themselves ────────────────────────────────────────────────────

  /**
   * One inbound sweep: every `fast` entity plus the per-store movement mirrors.
   *
   * `heavy` entities are excluded — see SyncTier. Still awaited internally by
   * `scheduledPull`, so the 5-minute poll and a manual sync can't overlap.
   */
  async syncNow(): Promise<SyncEntityResult[]> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled) {
      return [{ entity: 'all', count: 0, status: 'skipped', error: 'ERP mode is off' }];
    }
    const results: SyncEntityResult[] = [];
    for (const e of this.catalogEntities()) {
      if (e.tier !== 'fast') continue;
      // `receipts` reads customers the movement mirror may have just created, so
      // it runs after the movements below, not here.
      if (e.entity === 'receipts') continue;
      results.push(await this.runEntity(e.entity, e.run));
    }
    // Mirror ERP stock movements for EVERY warehouse cash-van knows — vans AND
    // normal stores (Main Store …) — so ERP IN/OUT/TRANSFER affect cash-van
    // stock on both the dashboard and the app. Each ERP transfer is two ledger
    // rows (OUT of source, IN to dest); iterating all warehouses mirrors both
    // legs, moving stock between the two cash-van stores.
    results.push(...(await this.pullAllMovements()));
    // ERP-native customer receipts → cash-van collections (customer-scoped).
    results.push(await this.runEntity('receipts', () => this.pullReceipts()));
    return results;
  }

  /**
   * Full master-data refresh (the dashboard "Refresh from ERP" button): re-pull
   * EVERY company-info / catalog record from the ERP — organization, stores,
   * items (incl. old ones + price/cost), and customers. These are full pulls (no
   * cursor), so existing/old records are re-synced too. Transactions/movements
   * are NOT touched here (they're incremental via syncNow).
   *
   * This one DOES include the heavy per-customer price pull: "Refresh from ERP"
   * is the explicit, deliberate rebuild, and it now runs in the background so its
   * length no longer times the caller out.
   */
  async refreshAll(): Promise<SyncEntityResult[]> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled) {
      return [{ entity: 'all', count: 0, status: 'skipped', error: 'ERP mode is off' }];
    }
    const results: SyncEntityResult[] = [];
    for (const e of this.catalogEntities()) {
      if (e.entity === 'receipts') continue; // a transaction feed, not master data
      results.push(await this.runEntity(e.entity, e.run));
    }
    return results;
  }

  /**
   * Nightly pull of the `heavy` entities — today just `customer_price`, which
   * costs one ERP call per active customer and cannot live in the 5-minute sweep.
   *
   * Checked every 15 min rather than scheduled with cron so it survives a restart:
   * a server that was down at 02:00 picks the run up on its next wake inside the
   * hour, and `lastHeavyRunDay` stops it repeating within the same day.
   */
  @Interval(HEAVY_SYNC_CHECK_MS)
  async scheduledHeavyPull(): Promise<void> {
    const now = new Date();
    if (now.getHours() !== HEAVY_SYNC_HOUR) return;
    const day = now.toISOString().slice(0, 10);
    if (this.lastHeavyRunDay === day) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    this.lastHeavyRunDay = day;
    for (const e of this.catalogEntities()) {
      if (e.tier !== 'heavy') continue;
      this.logger.log(`nightly ERP pull: ${e.entity}`);
      await this.runEntity(e.entity, e.run);
    }
    // Last, once the feed and the catalogue are as current as they get tonight.
    if (NIGHTLY_STOCK_RECONCILE) {
      this.logger.log('nightly ERP stock reconciliation');
      await this.runStockReconcile();
    }
  }

  @Interval(STOCK_RECONCILE_TICK_MS)
  async scheduledStockReconcile(): Promise<void> {
    if (STOCK_RECONCILE_EVERY_MIN === 0 || this.reconciling) return;
    if (Date.now() - this.lastAutoReconcileAt < STOCK_RECONCILE_EVERY_MIN * 60 * 1000) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) return;
    this.lastAutoReconcileAt = Date.now();
    await this.runStockReconcile();
  }

  private async runStockReconcile(): Promise<void> {
    await this.runEntity('stock-reconcile', async () => {
      const r = await this.reconcileStockToErp();
      for (const a of r.applied) {
        this.logger.log(
          `stock reconciled: store ${a.storeNumber}, ${a.pools} pool(s), ` +
            `${a.absQtyCorrected} piece(s) moved (${a.voucherNumber})`,
        );
      }
      for (const k of r.skipped) {
        this.logger.warn(`stock reconcile skipped store ${k.storeNumber}: ${k.reason}`);
      }
      return {
        count: r.applied.reduce((t, a) => t + a.pools, 0),
        skipped: r.skipped.reduce((t, k) => t + k.poolsDrifted, 0),
      };
    });
  }

  /**
   * Pull ERP categories → upsert cash-van product_categories. Dedup/link via
   * id-map (entity='category'); parent links resolve through the same map (the
   * ERP returns parents first, so a child's parent is already mapped).
   */
  private async pullCategories(): Promise<number> {
    const { data } = await this.erp.list<ErpCategory>('categories', { page: 1, pageSize: 500 });
    let n = 0;
    const seen = new Set<string>();
    for (const c of data) {
      if (!c.id || !c.name) continue;
      seen.add(String(c.id));
      const map = await this.idmap.findOne({ where: { entity: 'category', erpId: c.id } });
      let cat = map?.localId
        ? // withDeleted: a category the ERP deleted then re-created must be restored,
          // not duplicated past its still-soft-deleted twin.
          await this.productCategories.findOne({ where: { id: map.localId }, withDeleted: true })
        : null;
      if (!cat) cat = this.productCategories.create();
      cat.deletedAt = null; // restore if it had been pruned
      cat.nameAr = c.name;
      cat.nameEn = c.name;
      await this.productCategories.save(cat);
      await this.upsertIdMap('category', c.id, c.name, cat.id);
      n += 1;
    }
    // Parents in a second pass: the ERP may list a child before its parent, and
    // on a first pull that parent has no local id yet. Linked in the same pass,
    // the child stayed top-level until the next sync and its products were
    // filed under the wrong first level.
    for (const c of data) {
      if (!c.id || !c.name) continue;
      const map = await this.idmap.findOne({ where: { entity: 'category', erpId: c.id } });
      if (!map?.localId) continue;
      const pmap = c.parentId
        ? await this.idmap.findOne({ where: { entity: 'category', erpId: c.parentId } })
        : null;
      await this.productCategories.update({ id: map.localId }, { parentId: pmap?.localId ?? null });
    }
    // Categories deleted in the ERP → soft-delete locally (guarded against an empty pull).
    await this.pruneVanished('category', seen, async (id) => {
      await this.productCategories.softDelete(id);
    });
    return n;
  }

  /** Pull the ERP unit master → upsert cash-van units (keyed by code == unit name). */
  private async pullUnits(): Promise<number> {
    const { data } = await this.erp.list<ErpUnit>('units', { page: 1, pageSize: 500 });
    let n = 0;
    for (const u of data) {
      const code = (u.name ?? '').trim();
      if (!code) continue;
      let unit = await this.units.findOne({ where: { code } });
      if (!unit) unit = this.units.create({ code });
      unit.nameAr = unit.nameAr || code;
      unit.nameEn = code;
      unit.baseQty = Math.max(1, Math.round(Number(u.multiplier) || 1));
      await this.units.save(unit);
      n += 1;
    }
    return n;
  }

  /**
   * Pull ERP tobacco tax profiles → upsert cash-van tobacco_tax_profiles (keyed
   * by erp_id). Money fields (per-unit fixed amounts) arrive JOD major → fils.
   * Runs BEFORE items so a synced item can link to its (already-mapped) profile.
   */
  private async pullTobaccoProfiles(): Promise<number> {
    const { data } = await this.erp.list<ErpTobaccoProfile>('tobacco-tax-profiles');
    let n = 0;
    for (const p of data) {
      let row = await this.tobaccoProfiles.findOne({ where: { erpId: p.id } });
      if (!row) row = this.tobaccoProfiles.create({ erpId: p.id });
      row.name = p.name;
      row.description = p.description ?? null;
      row.taxBase = p.taxBase as TobaccoTaxProfile['taxBase'];
      row.salesTaxEnabled = p.salesTaxEnabled;
      row.salesTaxRate = Math.round(Number(p.salesTaxRate) || 0);
      row.specialTaxEnabled = p.specialTaxEnabled;
      row.specialTaxCalculationType = p.specialTaxCalculationType as TobaccoTaxProfile['specialTaxCalculationType'];
      row.specialTaxBase = p.specialTaxBase as TobaccoTaxProfile['specialTaxBase'];
      row.specialTaxRate = p.specialTaxRate != null ? Math.round(Number(p.specialTaxRate)) : null;
      row.specialTaxFixedAmount =
        p.specialTaxFixedAmount != null ? Math.round(Number(p.specialTaxFixedAmount) * 1000) : null;
      row.withheldTaxEnabled = p.withheldTaxEnabled;
      row.withheldTaxCalculationType = p.withheldTaxCalculationType as TobaccoTaxProfile['withheldTaxCalculationType'];
      row.withheldTaxBase = p.withheldTaxBase as TobaccoTaxProfile['withheldTaxBase'];
      row.withheldTaxAmount =
        p.withheldTaxAmount != null ? Math.round(Number(p.withheldTaxAmount) * 1000) : null;
      row.withheldTaxRate = p.withheldTaxRate != null ? Math.round(Number(p.withheldTaxRate)) : null;
      row.taxIncludedInConsumerPrice = p.taxIncludedInConsumerPrice ?? false;
      row.effectiveFrom = p.effectiveFrom ?? null;
      row.effectiveTo = p.effectiveTo ?? null;
      row.isActive = p.isActive ?? true;
      const saved = await this.tobaccoProfiles.save(row);
      await this.upsertIdMap('tobacco_profile', p.id, null, saved.id);
      n += 1;
    }
    return n;
  }

  /**
   * Mirror the ERP's Item Alternatives onto `item_cart.alt_group`.
   *
   * The ERP stores substitutes as PAIRS ("191 may stand in for 193"), but the only
   * question anything downstream asks is "are these two the same thing for this
   * purpose?", so the pairs are collapsed here into one key per mutually
   * substitutable SET: 130↔131↔132 becomes three rows all carrying `alt_group` 130.
   * A chain (a↔b, b↔c) is one set, which is why this is a union-find and not a
   * lookup of one row's direct partners. The key is the lowest item number in the
   * set — stable across syncs regardless of which pair happens to arrive first, and
   * legible when someone reads the column.
   *
   * `allowInSales = false` pairs are dropped: a van sells, and a substitution the
   * ERP has disabled for sales must not merge two lines on a customer's receipt.
   *
   * WIPE GUARD, same reasoning as pruneVanished: if the pull yields no pairs at all
   * (outage, auth blip, a scope the key lacks) that is not "the client deleted every
   * alternative" — the existing groups are left alone rather than cleared.
   */
  private async pullItemAlternatives(): Promise<EntityRunOutcome> {
    const pairs: Array<[string, string]> = [];
    // The ERP CLAMPS pageSize to 100 and says nothing about it. So the loop ends on
    // the reported total or an empty page — never on "the page came back smaller
    // than I asked for", which here would silently stop after the first 100 of 719
    // pairs and split every group beyond it.
    const pageSize = 100;
    let page = 1;
    let fetched = 0;
    let total = Number.POSITIVE_INFINITY;
    let skipped = 0;
    while (page <= 500) {
      const { data, total: t } = await this.erp.list<ErpItemAlternative>(
        'inventory/item-alternatives',
        { page, pageSize },
      );
      if (t) total = t;
      if (data.length === 0) break;
      fetched += data.length;
      for (const r of data) {
        const a = String(r.originalSkuCode ?? '').trim();
        const b = String(r.alternativeSkuCode ?? '').trim();
        if (!a || !b || a === b) continue;
        if (r.allowInSales === false) {
          skipped += 1;
          continue;
        }
        pairs.push([a, b]);
      }
      if (fetched >= total) break;
      page += 1;
    }

    // Union-find: each pair welds two items into the same set.
    const parent = new Map<string, string>();
    const find = (x: string): string => {
      let root = parent.get(x) ?? x;
      if (root !== x) {
        root = find(root);
        parent.set(x, root);
      }
      return root;
    };
    const union = (a: string, b: string): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    for (const [a, b] of pairs) {
      if (!parent.has(a)) parent.set(a, a);
      if (!parent.has(b)) parent.set(b, b);
      union(a, b);
    }

    // Set → its lowest item number, numeric-aware so "9" sorts before "130".
    const members = new Map<string, string[]>();
    for (const item of parent.keys()) {
      const root = find(item);
      const list = members.get(root) ?? [];
      list.push(item);
      members.set(root, list);
    }
    const groupOf = new Map<string, string>();
    for (const list of members.values()) {
      // A set of one is not a set: a pair both of whose sides were filtered out
      // leaves a lone member, and an item alone in its group must never merge.
      if (list.length < 2) continue;
      const key = [...list].sort((x, y) =>
        x.localeCompare(y, undefined, { numeric: true }),
      )[0];
      for (const item of list) groupOf.set(item, key);
    }

    if (groupOf.size === 0) {
      const existing: Array<{ n: string }> = await this.dataSource.query(
        `SELECT count(*)::text AS n FROM item_cart WHERE alt_group IS NOT NULL`,
      );
      if (Number(existing[0]?.n ?? 0) > 0) {
        this.logger.warn(
          'item_alternative: skipped — ERP returned no usable pairs (wipe guard)',
        );
        return { count: 0, skipped };
      }
      return { count: 0, skipped };
    }

    const itemNumbers = [...groupOf.keys()];
    const groups = itemNumbers.map((n) => groupOf.get(n) as string);
    // One statement for the whole catalogue: unnest the two parallel arrays into a
    // (item_number, group) table and join. `IS DISTINCT FROM` keeps the write to
    // rows that actually changed, so a no-op sync touches nothing.
    const stamped: [unknown[], number] = await this.dataSource.query(
      `UPDATE item_cart AS i
          SET alt_group = v.g
         FROM (SELECT unnest($1::text[]) AS n, unnest($2::text[]) AS g) AS v
        WHERE i.item_number = v.n
          AND i.alt_group IS DISTINCT FROM v.g`,
      [itemNumbers, groups],
    );
    // …and drop the group from any item the ERP no longer lists as an alternative.
    const cleared: [unknown[], number] = await this.dataSource.query(
      `UPDATE item_cart
          SET alt_group = NULL
        WHERE alt_group IS NOT NULL
          AND item_number <> ALL($1::text[])`,
      [itemNumbers],
    );
    const changed = (stamped[1] ?? 0) + (cleared[1] ?? 0);
    this.logger.log(
      `item_alternative: ${pairs.length} pairs → ${new Set(groupOf.values()).size} groups; ` +
        `${itemNumbers.length} items grouped, ${changed} row(s) updated`,
    );
    return { count: itemNumbers.length, skipped };
  }

  /** Pull ERP customers → upsert cash-van customers (keyed by code == customer_number). */
  /**
   * Everything the salesman half of a customer pull needs, read once: every rep
   * by code and code by rep, and which customers have a VanFlow salesman change
   * still on its way to the ERP. There is one CUSTOMER_SALESMAN outbox row per
   * customer, so "not yet delivered" is simply a row that is not `posted` — a
   * refused one included, since applying the ERP's value over it would undo the
   * VanFlow change that is sitting in the sync inbox waiting for someone.
   */
  private async salesmanSyncRun(): Promise<SalesmanSyncRun> {
    const reps = await this.reps.find({ select: { id: true, code: true } });
    const repIdByCode = new Map<string, string>();
    const codeByRepId = new Map<string, string>();
    for (const r of reps) {
      const code = normalizeSalesmanCode(r.code);
      if (!code) continue;
      repIdByCode.set(code, r.id);
      codeByRepId.set(r.id, code);
    }
    const rows: Array<{ ref: string }> = await this.dataSource.query(
      `SELECT ref FROM erp_outbox WHERE kind = 'CUSTOMER_SALESMAN' AND status <> 'posted'`,
    );
    return {
      repIdByCode,
      codeByRepId,
      inFlight: new Set(rows.map((r) => r.ref)),
      applied: 0,
      pushed: 0,
      unknown: new Map(),
    };
  }

  /**
   * Bring one customer's salesman in line with the ERP, by the rules in
   * customer-salesman-sync.ts. Mutates `cust` (the caller saves it) and returns
   * true when VanFlow's salesman should be sent to the ERP instead.
   *
   * Deliberately emits no `erp.customer.salesman`: that event means "VanFlow
   * changed it, tell the ERP", and a value that came FROM the ERP sent back to
   * it would be an echo at best and a loop at worst. The pull's own
   * `customer.changed`, with no repId, already tells every van — the new owner
   * and the previous one — to re-read its customers.
   */
  private syncSalesmanFromErp(cust: Customer, c: ErpCustomer, run: SalesmanSyncRun): boolean {
    const decision = decideSalesmanSync({
      erpCode: c.salesmanCode,
      seenBefore: cust.erpSalesmanSeenAt != null,
      lastSeen: cust.erpSalesmanCode,
      localCode: cust.repId ? run.codeByRepId.get(cust.repId) ?? null : null,
      pushInFlight: run.inFlight.has(cust.customerNumber),
      repExists: (code) => run.repIdByCode.has(code),
    });

    const record = () => {
      cust.erpSalesmanCode = normalizeSalesmanCode(c.salesmanCode);
      cust.erpSalesmanSeenAt = new Date();
    };

    switch (decision.kind) {
      case 'ignore':
        return false;
      case 'keep':
        if (decision.record) record();
        return false;
      case 'apply':
        cust.repId = decision.code ? run.repIdByCode.get(decision.code)! : null;
        // Chosen by a person in the ERP, so DIRECT: an area change here must not
        // quietly move the customer off the salesman the office picked there.
        cust.repSource = decision.code ? 'DIRECT' : null;
        record();
        run.applied += 1;
        return false;
      case 'push':
        record();
        run.pushed += 1;
        return true;
      case 'unknownRep':
        // Not recorded, so the next pull tries again — and succeeds the moment a
        // rep with this code exists.
        run.unknown.set(decision.code, (run.unknown.get(decision.code) ?? 0) + 1);
        return false;
    }
  }

  private async pullCustomers(): Promise<number> {
    const pageSize = 100;
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    let processed = 0;
    const seen = new Set<string>();
    const salesmen = await this.salesmanSyncRun();
    while (processed < total) {
      const { data, total: t } = await this.erp.list<ErpCustomer>('customers', { page, pageSize });
      total = t;
      if (data.length === 0) break;
      for (const c of data) {
        seen.add(String(c.id));
        // Anchor on the ERP customer id (stable), NOT the code — customers
        // created in the ERP UI have a NULL code, and we must still mirror them.
        const existingMap = await this.idmap.findOne({
          where: { entity: 'customer', erpId: String(c.id) },
        });
        // withDeleted: a customer the ERP deleted then restored must be un-pruned,
        // not re-inserted next to its soft-deleted self (customerNumber is unique).
        let cust = existingMap?.localId
          ? await this.customers.findOne({
              where: { customerNumber: existingMap.localId },
              withDeleted: true,
            })
          : null;
        if (!cust && c.code) {
          cust = await this.customers.findOne({
            where: { customerNumber: c.code },
            withDeleted: true,
          });
        }
        // Customer number: prefer the ERP code, else keep an already-assigned
        // local number, else derive a stable one from the ERP id.
        const number =
          cust?.customerNumber ?? c.code ?? `ERP-${String(c.id).slice(0, 8)}`;
        if (!cust) cust = this.customers.create({ customerNumber: number });
        cust.deletedAt = null; // restore if it had been pruned
        const display = c.name ?? c.code ?? number;
        cust.customerName = display;
        cust.nameAr = cust.nameAr || display; // don't clobber a curated Arabic name
        if (c.phone) cust.phone = c.phone;
        if (c.email) cust.email = c.email;
        if (c.taxNumber) cust.tin = c.taxNumber; // ERP taxNumber ↔ cash-van tin
        if (c.creditLimit != null) {
          cust.creditLimit = Number(c.creditLimit).toFixed(3); // ERP GET returns JOD major already
        }
        // AR: mirror payment terms + credit hold (see docs/SPEC-accounts-receivable.md).
        if (c.paymentTermsDays != null) cust.paymentTerms = Number(c.paymentTermsDays);
        if (c.creditHold != null) cust.creditHold = Boolean(c.creditHold);
        // ERP customer pricing assignment (drives customer_prices + the app lock).
        cust.erpPriceListId = c.priceListId ?? null;
        cust.erpPriceListName = c.priceListName ?? null;
        cust.allowManualPriceEdit = c.allowManualPriceEdit ?? true;
        // Tax exemption. Written on every pull, not just on insert — the whole
        // point is that granting or revoking it in the ERP reaches the van and
        // the phone on the next sync. Assigned unconditionally (not `if (x)`)
        // so REVOKING an exemption actually clears it here.
        cust.isTaxExempt = Boolean(c.isTaxExempt);
        cust.taxExemptionType = c.taxExemptionType ?? null;
        cust.taxExemptionNumber = c.taxExemptionNumber ?? null;
        cust.taxExemptionReason = c.taxExemptionReason ?? null;
        cust.taxExemptionValidFrom = c.taxExemptionValidFrom
          ? new Date(c.taxExemptionValidFrom)
          : null;
        cust.taxExemptionValidTo = c.taxExemptionValidTo
          ? new Date(c.taxExemptionValidTo)
          : null;
        const pushSalesman = this.syncSalesmanFromErp(cust, c, salesmen);
        await this.customers.save(cust);
        await this.upsertIdMap('customer', String(c.id), c.code ?? null, cust.customerNumber);
        // Queued AFTER the save: the push reads the customer when it sends, and
        // must find it — a customer this pull just created has no row before.
        if (pushSalesman) await this.outbox.requeueLatest('CUSTOMER_SALESMAN', cust.customerNumber);
      }
      processed += data.length;
      page += 1;
      if (page > 200) break; // safety cap (20k customers)
    }
    if (salesmen.applied || salesmen.pushed || salesmen.unknown.size) {
      // The unknown codes are the actionable part: a salesman the ERP assigns
      // customers to who has no rep here. Those customers stay as they are
      // until a rep with that code exists, and nothing else would say so.
      const unknown = [...salesmen.unknown.entries()]
        .map(([code, n]) => `${code} (${n})`)
        .join(', ');
      this.logger.log(
        `customer salesmen: ${salesmen.applied} taken from the ERP, ` +
          `${salesmen.pushed} sent to it` +
          (unknown ? `; no VanFlow rep for ERP salesman ${unknown}` : ''),
      );
    }
    // Customers deleted in the ERP → soft-delete locally (keeps their vouchers/
    // collections intact and readable; guarded against an empty pull).
    await this.pruneVanished('customer', seen, async (num) => {
      await this.customers.softDelete({ customerNumber: num });
    });
    // AR: mirror each customer's live open balance from the ERP onto total_debt so the
    // dashboard + van see receivables without recomputing. Best-effort — a failure here
    // must not fail the whole customer sync.
    try {
      await this.pullCustomerBalances();
    } catch (err) {
      this.logger.warn(
        `AR balance mirror skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Point customers at their ERP price list here as well as in pullPriceLists.
    // This is the pull that LEARNS a new assignment, and doing it only in the
    // other entity made "my customer has a price list in the ERP" depend on the
    // price-list pull succeeding — a different entity, with its own failures.
    try {
      await this.mirrorCustomerPriceListAssignments();
    } catch (err) {
      this.logger.warn(
        `price-list assignment mirror skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // An ERP pull can touch any rep's customers, and the batch does not track
    // which. Signal with no repId so every van re-pulls, rather than guessing
    // and leaving one holding stale credit limits or prices.
    if (processed > 0) {
      this.events.emit('customer.changed', { reason: 'erp.customers.pulled' });
    }
    return processed;
  }

  /**
   * Pull the ERP org-wide AR aging (`GET /api/v1/ar/aging`) and write each customer's
   * open receivable to `customers.total_debt`. Matches on the ERP customer id (via the
   * id-map) so code-less ERP customers are covered. See docs/SPEC-accounts-receivable.md.
   */
  private async pullCustomerBalances(): Promise<number> {
    const pageSize = 100;
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    let updated = 0;
    // Read once for the whole book: what cash-van has moved that the ERP has not
    // posted yet goes back on top of the ERP's figure — see unposted-debt.ts.
    const unposted = await unpostedDebtByCustomer(this.dataSource);
    while ((page - 1) * pageSize < total) {
      const { data, total: t } = await this.erp.list<ErpAgingRow>('ar/aging', { page, pageSize });
      total = t;
      if (data.length === 0) break;
      for (const row of data) {
        const map = await this.idmap.findOne({
          where: { entity: 'customer', erpId: String(row.customerId) },
        });
        const localNumber =
          map?.localId ?? (row.customerCode ? row.customerCode : null);
        if (!localNumber) continue;
        const cust = await this.customers.findOne({
          where: { customerNumber: localNumber },
        });
        if (!cust) continue;
        cust.totalDebt = withUnposted(Number(row.totalOpen ?? 0), unposted.get(cust.id));
        await this.customers.save(cust);
        updated += 1;
      }
      page += 1;
      if (page > 400) break; // safety cap
    }
    return updated;
  }

  /**
   * Mirror ERP price lists (`GET /api/v1/price-lists` + `/{id}`) into local
   * `price_lists` (origin='erp', rebuilt each sync) and map each customer's ERP
   * price-list assignment → the local mirror (`customers.price_list_id`), so the
   * price-list resolution + the app apply to ERP-assigned customers. Local
   * (dashboard-authored) lists and manual assignments are left untouched.
   */
  private async pullPriceLists(): Promise<EntityRunOutcome> {
    let processed = 0;
    // 1) Pull the lists (paginated).
    const lists: ErpPriceList[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (lists.length < total) {
      const { data, total: t } = await this.erp.list<ErpPriceList>('price-lists', {
        page,
        pageSize: 200,
      });
      total = t;
      if (data.length === 0) break;
      lists.push(...data);
      page += 1;
      if (page > 100) break;
    }
    const keptErpIds = new Set<string>();
    let skipped = 0;
    let priceChanges = 0;
    for (const l of lists) {
      keptErpIds.add(l.id);
      let local = await this.priceLists.findOne({ where: { erpId: l.id } });
      // Anchoring only on erpId meant an ERP list whose CODE already exists
      // locally — a dashboard-authored list, or an ERP list mirrored before it
      // had an erpId — hit uq_price_lists_code and threw, killing the entity for
      // every list after it (`price_list: failed, 0` on the live install). Adopt
      // the existing row by code instead: it is the same list by the only
      // identity the constraint cares about.
      if (!local && l.code) {
        local = await this.priceLists.findOne({ where: { code: l.code } });
        if (local) {
          this.logger.log(
            `Adopting existing price list '${l.code}' for ERP list ${l.id}`,
          );
        }
      }
      if (!local) local = this.priceLists.create({ erpId: l.id, code: l.code, origin: 'erp' });
      local.erpId = l.id;
      local.origin = 'erp';
      local.code = l.code;
      local.name = l.name ?? l.code;
      local.isActive = l.isActive ?? true;
      try {
        await this.priceLists.save(local);
      } catch (err) {
        // One unmirrorable list must not cost the other twelve.
        skipped += 1;
        this.logger.warn(
          `Skipped ERP price list ${l.code ?? l.id}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      // 2) Pull its items → one local row per ERP TIER, not one per item.
      //
      // This used to collapse every tier of an item down to the cheapest one.
      // The ERP prices per quantity band and per date window and picks the
      // highest matching minQty, so a list reading "1-9 → 1.000, 10+ → 0.900"
      // was charging 0.900 for a single unit here. Bands are mirrored verbatim
      // and PricingService applies the ERP's own selection rule.
      // One unreadable list must not cost the other twelve, NOR the customer
      // assignments at the end of this method. An unguarded throw here aborted
      // the whole pull, and the assignment step never ran — which is how a list
      // attached to a customer in the ERP failed to show up on that customer
      // here at all, not merely with stale prices.
      let detail: ErpPriceListDetail | null = null;
      try {
        detail = await this.erp.getOne<ErpPriceListDetail>(`price-lists/${l.id}`);
      } catch (err) {
        skipped += 1;
        this.logger.warn(
          `Skipped items of ERP price list ${l.code ?? l.id}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      const keptErpItemIds = new Set<string>();
      for (const it of detail?.items ?? []) {
        if (!it.skuCode) continue;
        const map = await this.idmap.findOne({ where: { entity: 'item', erpCode: it.skuCode } });
        const item = map?.localId
          ? await this.items.findOne({ where: { itemNumber: map.localId } })
          : null;
        if (!item) continue;
        const unitPrice = Math.round((Number(it.price) || 0) * 1000);
        const minQty = Number(it.minQty) > 0 ? Math.trunc(Number(it.minQty)) : 1;
        const maxQty = it.maxQty == null ? null : Math.trunc(Number(it.maxQty));
        const startDate = toDateOnly(it.startDate);
        const endDate = toDateOnly(it.endDate);
        const isActive = it.isActive ?? true;

        // An ERP tier is identified by the ERP's own row id, so re-pricing or
        // re-banding it updates that tier instead of creating a second one.
        // A list served before this change has rows with no erpItemId; adopt the
        // one for this item so the upgrade does not duplicate every price.
        let row = it.id
          ? await this.priceListItems.findOne({ where: { erpItemId: it.id } })
          : null;
        if (!row) {
          row = await this.priceListItems.findOne({
            where: { priceListId: local.id, itemId: item.id, erpItemId: IsNull() },
          });
        }
        if (it.id) keptErpItemIds.add(it.id);

        const unchanged =
          row &&
          Number(row.unitPrice) === unitPrice &&
          Number(row.minQty) === minQty &&
          (row.maxQty ?? null) === maxQty &&
          (row.startDate ?? null) === startDate &&
          (row.endDate ?? null) === endDate &&
          row.isActive === isActive &&
          (row.erpItemId ?? null) === (it.id ?? null);
        // Write only a tier that actually moved. A list is re-read on every
        // sweep, so an unconditional save rewrote every row every five minutes
        // and made "did a price change?" unanswerable.
        if (unchanged) {
          processed += 1;
          continue;
        }
        if (!row) row = this.priceListItems.create({ priceListId: local.id, itemId: item.id });
        row.priceListId = local.id;
        row.itemId = item.id;
        row.erpItemId = it.id ?? null;
        row.unitPrice = unitPrice;
        row.minQty = minQty;
        row.maxQty = maxQty;
        row.startDate = startDate;
        row.endDate = endDate;
        row.isActive = isActive;
        await this.priceListItems.save(row);
        priceChanges += 1;
        processed += 1;
      }
      // Prune tiers the ERP no longer serves. Only rows that carry an ERP id are
      // considered: a row with none is either dashboard-authored or was just
      // adopted above, and deleting those would drop a local price the ERP has
      // no way to give back.
      for (const e of await this.priceListItems.find({ where: { priceListId: local.id } })) {
        if (!e.erpItemId) continue;
        if (!keptErpItemIds.has(e.erpItemId)) {
          await this.priceListItems.delete(e.id);
          // A price the rep can no longer be given is as much a change as a new one.
          priceChanges += 1;
        }
      }
    }

    // 3) Drop ERP-origin lists that no longer exist upstream (keep local ones).
    for (const l of await this.priceLists.find({ where: { origin: 'erp' } })) {
      if (l.erpId && !keptErpIds.has(l.erpId)) {
        await this.customers.update({ priceListId: l.id }, { priceListId: null });
        await this.priceListItems.delete({ priceListId: l.id });
        await this.priceLists.delete(l.id);
      }
    }

    // 4) Mirror each customer's ERP assignment onto the local list.
    await this.mirrorCustomerPriceListAssignments();
    // Same rule as the item pull: signal only on a real price movement.
    if (priceChanges > 0) {
      this.logger.log(`price lists: ${priceChanges} price(s) changed — signalling vans`);
      this.events.emit('items.changed', { reason: 'erp.price-lists.pulled' });
    }
    return { count: processed, skipped };
  }

  /**
   * Point each customer at the local mirror of the price list the ERP gave them.
   *
   * Assign the list to a customer in the ERP and it appears, already selected,
   * on that customer in the dashboard — that is the whole contract here.
   *
   * CLEARING IS MIRRORED TOO. This used to `continue` on a customer with no ERP
   * list, so taking the list off a customer in the ERP left the old one attached
   * here for ever, and the van went on quoting a price list the ERP had already
   * withdrawn. "The same as the ERP" has to include the empty case.
   *
   * WHEN THE ERP NAMES A LIST, THE ERP WINS — including over a dashboard-authored
   * one. A customer sitting on "قائمة اسعار الجملة" here while the ERP says
   * "اسعار العقبة" is exactly the divergence this is meant to remove, and a rule
   * that protected the local choice would have kept the wrong list for ever.
   *
   * A local assignment is only honoured when the ERP names NO list. There the
   * ERP has no opinion to overrule, and clearing the merchant's own choice would
   * destroy something upstream cannot give back.
   *
   * Inactive customers are included. They were skipped, which meant reactivating
   * a customer surfaced whatever list they carried before rather than the one
   * the ERP holds now.
   */
  private async mirrorCustomerPriceListAssignments(): Promise<number> {
    // Every list once, rather than two findOne per customer. This walks the whole
    // customer table on each sweep, and at six thousand customers the per-row
    // lookups were the expensive part.
    const lists = await this.priceLists.find();
    const byId = new Map(lists.map((l) => [l.id, l]));
    const byErpId = new Map(
      lists.filter((l) => l.erpId).map((l) => [l.erpId as string, l]),
    );

    let changed = 0;
    for (const c of await this.customers.find()) {
      let target: string | null = null;

      if (c.erpPriceListId) {
        const mirrored = byErpId.get(c.erpPriceListId);
        // The list is named but not mirrored yet (one the item pull skipped, say).
        // Leave what is there rather than acting on a half-synced view.
        if (!mirrored) continue;
        // The ERP named a list, so it wins outright — a local choice does not
        // survive an explicit upstream assignment.
        target = mirrored.id;
      } else if (byId.get(c.priceListId ?? '')?.origin === 'local') {
        // No opinion from the ERP, and the merchant made their own choice here.
        // Keep it: the ERP has no API to receive it back.
        continue;
      }

      if ((c.priceListId ?? null) !== target) {
        c.priceListId = target;
        await this.customers.save(c);
        changed += 1;
      }
    }
    if (changed > 0) {
      this.logger.log(`price lists: ${changed} customer assignment(s) updated`);
    }
    return changed;
  }

  /**
   * Pull each active customer's RESOLVED prices from the ERP
   * (`GET /api/v1/prices?customerCode=`) and cache the real overrides into
   * `customer_prices` (drops DEFAULT_PRICE rows). ALL active customers are queried
   * — the ERP resolver returns special contract prices even for customers with no
   * assigned price list, so we must not filter on `erp_price_list_id`. One call
   * per customer: fine at this scale; a bulk/changed-only endpoint is the scale
   * follow-up. Dashboard-authored (origin='local') rows are left untouched.
   * Assumes `pullCustomers()` ran first.
   */
  /**
   * Pull every per-customer contract price in a handful of paginated calls.
   *
   * The ERP serves the raw agreements at `GET /api/v1/customer-prices`. Contract
   * prices are sparse — a few hundred rows — so this replaces the per-customer
   * walk of the whole catalogue that could not finish.
   *
   * Returns null when the ERP does not have the endpoint (an older build), and
   * the caller falls back to the slow path rather than silently syncing nothing.
   */
  private async pullCustomerPricesBulk(): Promise<number | null> {
    const rows: ErpCustomerPrice[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (rows.length < total) {
      let batch: { data: ErpCustomerPrice[]; total: number };
      try {
        batch = await this.erp.list<ErpCustomerPrice>('customer-prices', {
          page,
          pageSize: 500,
        });
      } catch (e) {
        // Only a missing endpoint means "this ERP is too old". Anything else is a
        // real failure and must not be mistaken for one, or a broken sync would
        // quietly downgrade to the path that cannot finish.
        const msg = e instanceof Error ? e.message : String(e);
        if (page === 1 && /\b404\b|not found/i.test(msg)) {
          this.logger.log(
            'ERP has no /customer-prices endpoint; falling back to the per-customer pull',
          );
          return null;
        }
        throw e;
      }
      total = batch.total;
      if (batch.data.length === 0) break;
      rows.push(...batch.data);
      page += 1;
      if (page > 200) break; // safety cap (100k rows)
    }

    // Group by ERP customer id so each customer is reconciled in one go.
    const byCustomer = new Map<string, ErpCustomerPrice[]>();
    for (const r of rows) {
      if (!r.customerId || !r.skuCode) continue;
      const arr = byCustomer.get(r.customerId) ?? [];
      arr.push(r);
      byCustomer.set(r.customerId, arr);
    }

    let processed = 0;
    const touched = new Set<string>();
    for (const [erpCustomerId, prices] of byCustomer) {
      const map = await this.idmap.findOne({
        where: { entity: 'customer', erpId: erpCustomerId },
      });
      if (!map?.localId) continue;
      const cust = await this.customers.findOne({
        where: { customerNumber: map.localId },
      });
      if (!cust) continue;
      touched.add(cust.id);
      processed += await this.applyCustomerPrices(cust.id, prices);
    }

    // A customer whose last contract price was withdrawn upstream appears in no
    // group at all, so their rows have to be cleared by absence rather than by
    // comparison. Local (dashboard-authored) rows are never touched.
    for (const e of await this.customerPrices.find()) {
      if (e.origin === 'local') continue;
      if (!touched.has(e.customerId)) await this.customerPrices.delete(e.id);
    }
    return processed;
  }

  /** Write one customer's contract prices, pruning the ERP rows that went away. */
  private async applyCustomerPrices(
    customerId: string,
    prices: ErpCustomerPrice[],
  ): Promise<number> {
    let processed = 0;
    const keptSkus = new Set<string>();
    for (const r of prices) {
      const sku = r.skuCode;
      keptSkus.add(sku);
      const map = await this.idmap.findOne({ where: { entity: 'item', erpCode: sku } });
      const item = map?.localId
        ? await this.items.findOne({ where: { itemNumber: map.localId } })
        : null;
      let itemUnitId: string | null = null;
      if (item && r.barcode) {
        const iu = await this.itemUnits.findOne({
          where: { itemId: item.id, barcode: r.barcode },
        });
        itemUnitId = iu?.id ?? null;
      }
      let row = await this.customerPrices.findOne({ where: { customerId, erpSku: sku } });
      // A dashboard-authored override is sticky — the ERP has no API to receive
      // it back, so a sync must never overwrite it.
      if (row && row.origin === 'local') continue;
      if (!row) row = this.customerPrices.create({ customerId, erpSku: sku });
      row.origin = 'erp';
      row.itemId = item?.id ?? null;
      row.itemUnitId = itemUnitId;
      row.barcode = r.barcode ?? null;
      row.unitPrice = Math.round((Number(r.price) || 0) * 1000); // ERP major → fils
      row.priceSource = 'CUSTOMER_PRICE';
      row.syncedAt = new Date();
      await this.customerPrices.save(row);
      processed += 1;
    }
    for (const e of await this.customerPrices.find({ where: { customerId } })) {
      if (e.origin === 'local') continue;
      if (!keptSkus.has(e.erpSku)) await this.customerPrices.delete(e.id);
    }
    return processed;
  }

  private async pullCustomerPrices(): Promise<number> {
    // BOUNDED AND RESUMABLE.
    //
    // This asks the ERP to resolve every SKU for one customer, paginated — so it
    // is one HTTP round trip per page PER CUSTOMER. At a few thousand customers
    // that is tens of thousands of calls and the run never reached the end: it
    // never wrote a cursor, so the next run started again at the first customer
    // and no later customer was ever synced. On the dashboard it sat at
    // "running" with a count of 0 for as long as anyone cared to watch.
    //
    // So each run takes a slice: it starts after the customer the last run
    // stopped at, works until the budget is spent, and records where it got to.
    // Progress is made every run and the entity always finishes. Reaching the
    // end clears the mark, and the next run starts from the top again.
    // One bulk call beats tens of thousands of per-customer ones. Only an ERP
    // that does not serve the endpoint falls through to the walk below.
    const bulk = await this.pullCustomerPricesBulk();
    if (bulk !== null) {
      const done = await this.cursors.findOne({ where: { entity: 'customer_price' } });
      if (done?.resumeKey) {
        done.resumeKey = null; // the slow path's place-marker is meaningless now
        await this.cursors.save(done);
      }
      return bulk;
    }

    const all = await this.customers.find({
      where: { isActive: true },
      order: { customerNumber: 'ASC' },
    });
    const cursor = await this.cursors.findOne({ where: { entity: 'customer_price' } });
    const resumeAfter = cursor?.resumeKey ?? null;
    const startAt = resumeAfter
      ? all.findIndex((c) => c.customerNumber > resumeAfter)
      : 0;
    // A resume mark for a customer that has since been deleted, or one that now
    // sorts last, leaves nothing after it — begin again rather than do nothing.
    const custs = startAt < 0 ? all : all.slice(startAt);

    const deadline = Date.now() + CUSTOMER_PRICE_BUDGET_MS;
    let lastDone: string | null = null;
    let ranOut = false;

    let processed = 0;
    for (const cust of custs) {
      if (Date.now() > deadline) {
        ranOut = true;
        break;
      }
      // Identify the customer to the ERP. Customers created in the ERP UI have a
      // NULL code — FlowVan shows them as `ERP-<id>` — so CODE alone can't reach
      // them. The id-map always holds the ERP customer id (`erpId`); prefer that
      // (`/prices?customerId=`). Fall back to a real code, else skip FlowVan-only
      // customers the ERP has never heard of.
      const idmap = await this.idmap.findOne({
        where: { entity: 'customer', localId: cust.customerNumber },
      });
      const idQuery: { customerId?: string; customerCode?: string } = {};
      if (idmap?.erpId) idQuery.customerId = idmap.erpId;
      else if (idmap?.erpCode) idQuery.customerCode = idmap.erpCode;
      else if (cust.customerNumber && !cust.customerNumber.startsWith('ERP-'))
        idQuery.customerCode = cust.customerNumber;
      if (!idQuery.customerId && !idQuery.customerCode) continue;
      try {
        processed += await this.syncCustomerPricesFor(cust, idQuery);
      } catch (e) {
        // One customer failing must NOT abort the whole pull. The ERP returns
        // HTTP 400 CUSTOMER_NOT_FOUND for an id/code it doesn't have — skip + continue.
        this.logger.warn(
          `customer-price pull skipped ${cust.customerNumber}: ${e instanceof Error ? e.message : e}`,
        );
      }
      // Written even when that customer failed: a customer the ERP will never
      // answer for must not be retried first on every run, blocking everyone
      // behind them for ever.
      lastDone = cust.customerNumber;
    }

    // Out of budget → remember the place. Finished the list → clear it, so the
    // next run starts from the top and picks up anything that changed.
    const c = cursor ?? this.cursors.create({ entity: 'customer_price' });
    c.resumeKey = ranOut ? lastDone : null;
    await this.cursors.save(c);
    if (ranOut) {
      const done = lastDone
        ? all.findIndex((x) => x.customerNumber === lastDone) + 1
        : all.length - custs.length;
      this.logger.log(
        `customer prices: budget spent after ${done}/${all.length} customers; ` +
          `resuming after ${lastDone ?? 'the same point'} next run`,
      );
    }
    return processed;
  }

  /** Pull + cache ONE customer's resolved ERP prices. Returns rows upserted. */
  private async syncCustomerPricesFor(
    cust: Customer,
    idQuery: { customerId?: string; customerCode?: string },
  ): Promise<number> {
    let processed = 0;
    // Fetch all resolved prices for this customer (paginated).
    const rows: ErpPrice[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (rows.length < total) {
      const { data, total: t } = await this.erp.list<ErpPrice>('prices', {
        ...idQuery,
        page,
        pageSize: 200,
      });
      total = t;
      if (data.length === 0) break;
      rows.push(...data);
      page += 1;
      if (page > 100) break; // safety cap
    }
    // Keep only the customer's OWN contract prices.
    //
    // PRICE_LIST rows used to be cached here too, and that quietly defeated the
    // price list itself: /prices resolves at qty 1, PricingService consults
    // customer_prices BEFORE the list, so the qty-1 price was returned for every
    // quantity and the list's own bands never got a look in. The list is
    // mirrored locally with its bands now, so it answers for itself; this table
    // is for what the list cannot express — a price agreed with one customer.
    const overrides = rows.filter((r) => {
      if (!r.skuCode) return false;
      const src = (r.priceSource ?? '').toUpperCase();
      return src === 'CUSTOMER_PRICE';
    });
    const keptSkus = new Set<string>();
    for (const r of overrides) {
      const sku = r.skuCode;
      keptSkus.add(sku);
      // Resolve the cash-van item + specific unit for this ERP SKU.
      const map = await this.idmap.findOne({ where: { entity: 'item', erpCode: sku } });
      const item = map?.localId
        ? await this.items.findOne({ where: { itemNumber: map.localId } })
        : null;
      let itemUnitId: string | null = null;
      if (item && r.barcode) {
        const iu = await this.itemUnits.findOne({
          where: { itemId: item.id, barcode: r.barcode },
        });
        itemUnitId = iu?.id ?? null;
      }
      let row = await this.customerPrices.findOne({
        where: { customerId: cust.id, erpSku: sku },
      });
      // A dashboard-authored (local) override is sticky — the ERP sync must
      // never overwrite it (the ERP has no API to receive it back).
      if (row && row.origin === 'local') continue;
      if (!row) row = this.customerPrices.create({ customerId: cust.id, erpSku: sku });
      row.origin = 'erp';
      row.itemId = item?.id ?? null;
      row.itemUnitId = itemUnitId;
      row.barcode = r.barcode ?? null;
      row.unitPrice = Math.round((Number(r.price) || 0) * 1000); // ERP major → fils
      row.priceSource = r.priceSource ?? null;
      row.erpPriceListId = cust.erpPriceListId ?? null;
      row.syncedAt = new Date();
      await this.customerPrices.save(row);
      processed += 1;
    }
    // Prune ERP-owned overrides that no longer apply; keep local (dashboard) ones.
    // This also clears the PRICE_LIST rows earlier versions cached here, which
    // were shadowing the price list's own quantity bands.
    const existing = await this.customerPrices.find({ where: { customerId: cust.id } });
    for (const e of existing) {
      if (e.origin === 'local') continue;
      if (!keptSkus.has(e.erpSku)) await this.customerPrices.delete(e.id);
    }
    return processed;
  }

  /**
   * Mirror the invoices the OFFICE raised in the ERP, and credit the rep.
   *
   * A shop invoiced in the ERP produces no cash-van voucher, so the rep who
   * services it saw none of that money: not on the customer's statement, and
   * not on their target, which counts voucher_headers and nothing else. A rep
   * could serve a customer all month and show zero.
   *
   * WHAT IS SKIPPED, AND WHY IT MATTERS MOST
   * An invoice cash-van itself pushed comes back over this same endpoint marked
   * `origin: VAN_SALES`. Storing it would count one van sale TWICE — once as the
   * voucher this database already holds, and again as the ERP invoice that
   * voucher created — and a target inflated to double is worse than one that
   * misses, because nobody questions a number that flatters them.
   *
   * A voided invoice is removed rather than skipped: it may already be here from
   * before it was voided, and leaving it would keep crediting a sale the ERP has
   * cancelled.
   *
   * The rep is resolved from the customer's assignment and STORED. Reassigning a
   * customer tomorrow must not rewrite last month's achieved figure for the rep
   * who actually did the work.
   *
   * Incremental on `updatedSince`, so a re-sync reads only what changed.
   */
  private async pullErpInvoices(): Promise<number> {
    const cursor = await this.cursors.findOne({ where: { entity: 'erp_invoice' } });
    const rereadForOrders = await this.needsOrderInvoiceReread();
    const since =
      !rereadForOrders && cursor?.updatedSince ? cursor.updatedSince.toISOString() : undefined;

    let processed = 0;
    let maxTs: Date | null = cursor?.updatedSince ?? null;
    let page = 1;
    let total = Number.POSITIVE_INFINITY;

    while (processed < total) {
      const { data, total: t } = await this.erp.list<ErpInvoiceDto>('sales-invoices', {
        page,
        pageSize: 200,
        ...(since ? { updatedSince: since } : {}),
      });
      total = t;
      if (data.length === 0) break;

      for (const inv of data) {
        processed += 1;
        const updated = inv.updatedAt ? new Date(inv.updatedAt) : null;
        if (updated && !Number.isNaN(updated.getTime())) {
          if (!maxTs || updated > maxTs) maxTs = updated;
        }
        await this.applyErpInvoice(inv);
      }

      page += 1;
      if (page > 500) break; // safety cap
    }

    if (maxTs) {
      const c = cursor ?? this.cursors.create({ entity: 'erp_invoice' });
      c.updatedSince = maxTs;
      await this.cursors.save(c);
    }
    if (rereadForOrders) {
      await this.cursors.save(
        this.cursors.create({ entity: ORDER_INVOICE_REREAD, updatedSince: new Date() }),
      );
    }
    return processed;
  }

  /**
   * Whether every ERP invoice must be read again, once, to find the ones that
   * were a salesman's order.
   *
   * Invoices already mirrored before the ERP could name their order sit behind
   * the cursor and would never be looked at again. The re-read waits until the
   * ERP actually sends `salesOrderExternalRef` — deployed before the ERP, a
   * re-read would find nothing and then never run again.
   */
  private async needsOrderInvoiceReread(): Promise<boolean> {
    if (await this.cursors.findOne({ where: { entity: ORDER_INVOICE_REREAD } })) return false;
    const { data } = await this.erp.list<ErpInvoiceDto>('sales-invoices', { page: 1, pageSize: 1 });
    return data.length > 0 && 'salesOrderExternalRef' in data[0];
  }

  /** Store, update or remove one mirrored ERP invoice. */
  private async applyErpInvoice(inv: ErpInvoiceDto): Promise<void> {
    if (!inv.id) return;
    const existing = await this.erpInvoices.findOne({ where: { erpId: String(inv.id) } });

    // A salesman's ORDER, invoiced by the office. It becomes his SALE rather
    // than an office invoice, so it is counted once, and for him.
    const order = inv.salesOrderExternalRef
      ? await this.headers.findOne({
          where: { voucherNumber: inv.salesOrderExternalRef, transKind: 'ORDER' },
        })
      : null;
    if (order && !(await this.soldInVanflow(order.voucherNumber, inv.invoiceNumber))) {
      if (existing) await this.erpInvoices.delete(existing.id);
      if ((inv.status ?? '').toLowerCase() === 'voided') {
        await this.dropOrderSale(inv);
      } else {
        await this.mirrorOrderSale(inv, order);
      }
      return;
    }

    // Ours already, or cancelled upstream — either way it must not be counted.
    // Delete rather than skip: it may already be here from before it was voided
    // or before this rule existed.
    const isOurs = (inv.origin ?? '').toUpperCase() === 'VAN_SALES' || Boolean(inv.externalId);
    const isVoid = (inv.status ?? '').toLowerCase() === 'voided';
    if (isOurs || isVoid) {
      if (existing) await this.erpInvoices.delete(existing.id);
      return;
    }

    const issued = inv.issuedAt ? new Date(inv.issuedAt) : null;
    // A document with no date has no period, so it can belong to no month's
    // target. Storing it would make the figures depend on when it was synced.
    if (!issued || Number.isNaN(issued.getTime())) return;

    // The ERP customer id → the local customer → the rep who services them.
    let customerId: string | null = null;
    let repId: string | null = null;
    if (inv.customerId) {
      const map = await this.idmap.findOne({
        where: { entity: 'customer', erpId: String(inv.customerId) },
      });
      if (map?.localId) {
        const cust = await this.customers.findOne({
          where: { customerNumber: map.localId },
        });
        customerId = cust?.id ?? null;
        repId = cust?.repId ?? null;
      }
    }

    const row = existing ?? this.erpInvoices.create({ erpId: String(inv.id) });
    row.invoiceNumber = inv.invoiceNumber ?? null;
    row.issuedAt = issued;
    row.erpCustomerId = inv.customerId ? String(inv.customerId) : null;
    row.customerId = customerId;
    // An invoice already credited to a rep keeps that rep even if the customer
    // has since been reassigned; only an UNcredited one may adopt one now.
    if (!existing || !existing.repId) row.repId = repId;
    row.salesmanName = inv.salesmanName ?? null;
    row.paymentType = inv.paymentType ?? null;
    row.status = inv.status ?? null;
    row.origin = 'ERP';
    row.totalFils = String(toFils(inv.totalAmount));
    row.taxFils = String(toFils(inv.totalTax));
    row.paidFils = String(toFils(inv.amountPaid));
    row.syncedAt = new Date();
    await this.erpInvoices.save(row);
  }

  /**
   * Write the SALE an invoiced ORDER became, release the order's hold on the
   * van, and close the order. See order-invoice-sale.ts for why it is shaped
   * the way it is. Idempotent on the SALE's number.
   */
  private async mirrorOrderSale(inv: ErpInvoiceDto, order: VoucherHeader): Promise<void> {
    if (!inv.invoiceNumber) return;
    const voucherNumber = orderSaleNumber(inv.invoiceNumber);
    if (await this.headers.exist({ where: { voucherNumber } })) return;

    const detail = await this.erp.getOne<ErpInvoiceDetail>(`sales-invoices/${inv.id}`);
    if (!detail) return;
    const orderLines = await this.txns.find({ where: { voucherNumber: order.voucherNumber } });
    const vanStore =
      orderLines.map((l) => l.storeNumber ?? l.fromStoreNumber ?? null).find((s) => !!s) ?? null;

    const resolved = new Map<string, ResolvedItem | null>();
    for (const it of detail.items ?? []) {
      if (it.skuCode && !resolved.has(it.skuCode)) {
        resolved.set(it.skuCode, await this.itemForSku(it.skuCode));
      }
    }
    const sale = buildOrderSale(
      { ...detail, paymentType: detail.paymentType ?? inv.paymentType },
      {
        voucherNumber: order.voucherNumber,
        userCode: order.userCode,
        customerNumber: order.customerNumber,
        isTaxExempt: order.isTaxExempt,
        taxExemptionSource: order.taxExemptionSource,
        taxExemptionNumber: order.taxExemptionNumber,
        taxExemptionReason: order.taxExemptionReason,
        taxExemptionType: order.taxExemptionType,
        notes: order.notes,
      },
      vanStore,
      (sku) => resolved.get(sku) ?? null,
    );
    if (!sale) return;
    if (sale.unresolvedSkus.length) {
      this.logger.warn(
        `${voucherNumber}: SKU(s) ${sale.unresolvedSkus.join(', ')} have no cash-van item — ` +
          'those lines are left off, so they cannot be returned from the van',
      );
    }

    await this.dataSource.transaction(async (em) => {
      await em.getRepository(VoucherHeader).save(em.getRepository(VoucherHeader).create(sale.header));
      if (sale.lines.length) {
        await em.getRepository(VoucherTransaction).save(
          sale.lines.map((l) => em.getRepository(VoucherTransaction).create(l)),
        );
      }
      await em.getRepository(Payment).save(em.getRepository(Payment).create(sale.payment));

      const map = await em.getRepository(ErpIdMap).findOne({
        where: { entity: 'voucher', erpId: voucherNumber },
      });
      const m = map ?? em.getRepository(ErpIdMap).create({ entity: 'voucher', erpId: voucherNumber });
      m.localId = voucherNumber;
      m.erpCode = inv.invoiceNumber!;
      await em.getRepository(ErpIdMap).save(m);

      if (!order.isFulfilled) {
        await this.releaseOrderHold(em, order.userCode, orderLines);
        await em.getRepository(VoucherHeader).update({ id: order.id }, { isFulfilled: true });
      }
    });
    this.logger.log(
      `Order ${order.voucherNumber} invoiced in the ERP as ${inv.invoiceNumber} → ${voucherNumber} for ${order.userCode}`,
    );
  }

  /**
   * The order was already turned into a sale here (the dashboard's convert
   * button), so the salesman has his sale and it already counts. An ERP invoice
   * raised from the same order as well is a second invoice for the same goods;
   * making it a second sale would count it twice, so it stays an office invoice
   * as before.
   */
  private async soldInVanflow(orderNumber: string, invoiceNumber?: string | null): Promise<boolean> {
    const own = invoiceNumber ? orderSaleNumber(invoiceNumber) : null;
    const sales = await this.headers.find({
      where: { referenceVoucherNumber: orderNumber, transKind: 'SALE' },
      select: { voucherNumber: true },
    });
    return sales.some((s) => s.voucherNumber !== own);
  }

  /**
   * The ERP voided the invoice an order became. Its SALE goes too, unless a
   * RETURN already stands against it — that return is real, and removing the
   * sale under it would leave it pointing at nothing.
   */
  private async dropOrderSale(inv: ErpInvoiceDto): Promise<void> {
    if (!inv.invoiceNumber) return;
    const voucherNumber = orderSaleNumber(inv.invoiceNumber);
    if (!(await this.headers.exist({ where: { voucherNumber } }))) return;
    if (await this.headers.exist({ where: { referenceVoucherNumber: voucherNumber, transKind: 'RETURN' } })) {
      this.logger.warn(`${voucherNumber}: its ERP invoice was voided but a return stands against it; kept`);
      return;
    }
    await this.dataSource.transaction(async (em) => {
      await em.getRepository(Payment).delete({ voucherNumber });
      await em.getRepository(VoucherTransaction).delete({ voucherNumber });
      await em.getRepository(VoucherHeader).delete({ voucherNumber });
      await em.getRepository(ErpIdMap).delete({ entity: 'voucher', erpId: voucherNumber });
    });
  }

  /**
   * Release what the ORDER reserved on the salesman's van, without taking it
   * off the van: the ERP shipped these goods from its own warehouse.
   */
  private async releaseOrderHold(
    em: import('typeorm').EntityManager,
    userCode: string,
    lines: VoucherTransaction[],
  ): Promise<void> {
    const rows: Array<{ id: string }> = await em.query(
      `SELECT r.id FROM reps r JOIN users u ON u.id = r.user_id WHERE u.user_number = $1 LIMIT 1`,
      [userCode],
    );
    const repId = rows[0]?.id;
    if (!repId) return;
    for (const l of lines) {
      const qty = Math.round(Number(l.itemQty) || 0);
      if (qty <= 0) continue;
      await em.query(
        `UPDATE van_stock vs
            SET reserved = GREATEST(0, vs.reserved - $3), snapshot_at = now()
           FROM item_cart ic
          WHERE ic.item_number = $2 AND vs.product_id = ic.id
            AND vs.rep_id = $1 AND vs.stock_unit_code = $4`,
        [repId, l.itemNumber, qty, l.stockUnitCode ?? ''],
      );
    }
  }

  /** The cash-van item behind an ERP SKU: a colour/variant unit first, then the item itself. */
  private async itemForSku(sku: string): Promise<ResolvedItem | null> {
    const unit = await this.itemUnits.findOne({ where: { erpSkuCode: sku } });
    if (unit) {
      const item = await this.items.findOne({ where: { id: unit.itemId } });
      if (item) return { itemNumber: item.itemNumber, itemName: item.nameAr || item.name, itemUnitId: unit.id };
    }
    const map = await this.idmap.findOne({ where: { entity: 'item', erpCode: sku } });
    const item = await this.items.findOne({ where: { itemNumber: map?.localId ?? sku } });
    return item ? { itemNumber: item.itemNumber, itemName: item.nameAr || item.name, itemUnitId: null } : null;
  }

  /**
   * Which cash-van customer a pulled receipt belongs to.
   *
   * BY ID FIRST, because the code is the half that goes missing. `customers
   * .code` is nullable in the ERP and a customer created there usually has
   * none; cash-van then invents an `ERP-<uuid-prefix>` number just to have
   * something to key on, so matching a feed's code against `customerNumber`
   * finds nobody. Those receipts were dropped — the rep's collection never
   * appeared, and the customer's local ledger stayed short by the money they
   * had actually paid. The id-map holds the ERP id for exactly this.
   *
   * The code is still tried, because a customer that HAS one may not be in the
   * id-map yet on a first sync.
   */
  private async receiptCustomer(r: ErpReceipt) {
    if (r.customerId) {
      const map = await this.idmap.findOne({
        where: { entity: 'customer', erpId: r.customerId },
      });
      if (map?.localId) {
        const byMap = await this.customers.findOne({
          where: { customerNumber: map.localId },
        });
        if (byMap) return byMap;
      }
    }
    if (!r.customerCode) return null;
    return this.customers.findOne({ where: { customerNumber: r.customerCode } });
  }

  /**
   * Inbound mirror (ERP → cash-van) of customer payment receipts. The ERP feed
   * already excludes our own pushed receipts (van_sales-tagged), so only
   * ERP-native receipts arrive. Each becomes a confirmed cash-van collection,
   * attributed to the customer's assigned rep. Receipts for unknown customers or
   * customers with no rep are skipped (can't attribute a collection).
   */
  private async pullReceipts(): Promise<number> {
    const cursor = await this.cursors.findOne({ where: { entity: 'receipts' } });
    const since = cursor?.updatedSince ? cursor.updatedSince.toISOString() : undefined;
    let n = 0;
    let maxTs = cursor?.updatedSince ?? null;
    let page = 1;
    for (;;) {
      const { data } = await this.erp.list<ErpReceipt>('receipts', { since, page, pageSize: 200 });
      if (data.length === 0) break;
      for (const r of data) {
        const ts = r.createdAt ? new Date(r.createdAt) : null;
        if (ts && (!maxTs || ts > maxTs)) maxTs = ts;
        const seen = await this.idmap.findOne({ where: { entity: 'receipt', erpId: r.id } });
        if (seen) continue;
        const customer = await this.receiptCustomer(r);
        if (!customer?.repId) continue; // unknown customer / unassigned → can't attribute
        // Van-store payment rule: cash/cheque for a van store are created ONLY in
        // the dashboard / cash-van app — never mirrored from the ERP. Skip the
        // receipt if the customer's rep is tied to a van store.
        const rep = await this.reps.findOne({ where: { id: customer.repId } });
        const store = rep?.code
          ? await this.whs.findOne({ where: { whNumber: rep.code } })
          : null;
        if (store?.isVan) continue;
        const collection = await this.collections.save(
          this.collections.create({
            repId: customer.repId,
            customerId: customer.id,
            amount: Math.round((Number(r.amount) || 0) * 1000), // major → fils
            method: 'cash',
            status: 'confirmed',
            collectedAt: ts ?? new Date(),
            confirmedAt: new Date(),
            // ERP receipt id is tracked in erp_id_map (payment_id has a local FK).
            note: r.note ?? null,
          }),
        );
        await this.upsertIdMap('receipt', r.id, null, collection.id);
        n += 1;
      }
      if (data.length < 200) break;
      page += 1;
      if (page > 50) break;
    }
    if (maxTs) {
      const c = cursor ?? this.cursors.create({ entity: 'receipts' });
      c.updatedSince = maxTs;
      await this.cursors.save(c);
    }
    return n;
  }

  /** Every warehouse + van-store code cash-van knows (dedup'd). */
  private async allStoreCodes(): Promise<string[]> {
    const [whs, reps] = await Promise.all([
      this.whs.find({ select: { whNumber: true } }),
      this.reps.find({ select: { code: true } }),
    ]);
    return [
      ...new Set(
        [...whs.map((w) => w.whNumber), ...reps.map((r) => r.code)].filter(
          (c): c is string => !!c,
        ),
      ),
    ];
  }

  /**
   * The store codes the movement mirror should actually ask the ERP about.
   *
   * `allStoreCodes()` is every warehouse AND every rep code cash-van holds, and
   * the mirror used to probe all of them every sweep. Most are not ERP warehouses
   * at all — the ERP answers those with an empty 200, so each cost a round-trip
   * and a cursor row that reads `ok, 0` forever and hides the stores that really
   * are failing. `erp_id_map(entity:'warehouse')` is written by `pullWarehouses`
   * for exactly the warehouses the ERP returned, so it is the honest list.
   *
   * Falls back to the full set when the map is empty — a fresh install that has
   * not pulled warehouses yet must still be able to sync.
   */
  /** ERP stock row → cash-van store, by ERP warehouse id first (see buildStoreResolver). */
  private async erpStoreResolver(stores: Warehouse[]) {
    const mapped = await this.idmap.find({ where: { entity: 'warehouse' } });
    return buildStoreResolver(stores, mapped);
  }

  private async erpStoreCodes(): Promise<string[]> {
    const mapped = await this.idmap.find({ where: { entity: 'warehouse' } });
    const codes = [
      ...new Set(
        mapped
          .map((m) => m.erpCode ?? m.localId)
          .filter((c): c is string => !!c),
      ),
    ];
    return codes.length > 0 ? codes : this.allStoreCodes();
  }

  /**
   * Mirror the ERP stock-movement ledger for every store into cash-van (the
   * per-store cursor + `movement` id-map make it idempotent). Runs inside
   * `syncNow` (5-min).
   */
  async pullAllMovements(): Promise<SyncEntityResult[]> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled) return [];
    const results: SyncEntityResult[] = [];
    for (const store of await this.erpStoreCodes()) {
      results.push(
        await this.runEntity(`movements:${store}`, () => this.pullMovementsForStore(store)),
      );
    }
    // If any ERP movement landed (an ERP transfer/adjustment to a van, pulled via
    // the webhook fast-path), tell the vans to refresh their stock in real time.
    // The mirror inserts vouchers directly, so it does NOT emit erp.voucher.posted
    // — this is the signal for the ERP-driven path. No rep is named (an ERP change
    // can touch any van), so it fans out to all; each pulls a small ledger and the
    // unaffected no-op. Emitted ONCE per sync, so a bulk catch-up does not spam.
    const applied = results.reduce((n, r) => n + (r.count || 0), 0);
    if (applied > 0) {
      this.events.emit('stock.changed', { reason: 'erp.movements.pulled' });
    }
    return results;
  }

  /**
   * Inbound mirror (ERP → cash-van) for ONE warehouse (van or normal). Pulls the
   * ERP stock-movement ledger past the store's cursor and creates a REAL,
   * stock-affecting cash-van voucher of the SAME kind for each movement (SALE,
   * RETURN, TRANSFER, IN, OUT). The ERP feed already excludes cash-van's own
   * pushes (tagged source='van'), so this never echoes our outbound documents;
   * the `ERP-MV-` prefix + a 'movement' id-map row also dedup and stop the
   * posted-event handler from pushing them back.
   *
   * **Nothing is lost on the way in.** Two holes let movements vanish for good,
   * and each one left a van permanently short of what the ERP says it holds:
   *
   *  - The cursor was a `createdAt` timestamp, and a transaction's rows carry its
   *    START time. A posting that committed late sat behind the cursor and was
   *    never returned. The cursor is now the ERP's `seq`, re-read with an overlap
   *    (see MOVEMENT_SEQ_OVERLAP) that the id-map makes free of double counting.
   *  - A movement that failed to mirror was stepped over and the cursor moved on.
   *    It now goes to `erp_movement_retry` and is retried every run until it
   *    lands; the cursor still advances, so one bad row never stalls a store.
   */
  private async pullMovementsForStore(store: string): Promise<EntityRunOutcome> {
    const entity = `movements:${store}`;
    const cursor = await this.cursors.findOne({ where: { entity } });

    // Old failures first: most were waiting on a catalogue sync that has since run.
    let n = await this.retryUnmirroredMovements(store);
    let skipped = 0;

    const seqCursor = cursor?.seqCursor != null ? Number(cursor.seqCursor) : null;
    // Seq when we have one. Otherwise — the first run after the upgrade, or an ERP
    // that predates seq — the old timestamp, recording seq as it goes past.
    const position =
      seqCursor !== null
        ? { sinceSeq: Math.max(0, seqCursor - MOVEMENT_SEQ_OVERLAP) }
        : { since: cursor?.updatedSince ? cursor.updatedSince.toISOString() : undefined };

    let maxSeq = seqCursor;
    let maxTs = cursor?.updatedSince ?? null;
    let page = 1;
    for (;;) {
      const { data } = await this.erp.list<ErpMovement>('stock-movements', {
        warehouseCode: store,
        ...position,
        page,
        // The ERP's real ceiling. Asking for 200 got 100 and the loop below then
        // read a FULL page as the last one, so a store never mirrored more than
        // one page per run.
        pageSize: 100,
      });
      if (data.length === 0) break;

      // One query per page, not per row: with the overlap most of a page is
      // movements already mirrored.
      const seen = new Set(
        (
          await this.idmap.find({
            where: { entity: 'movement', erpId: In(data.map((mv) => mv.id)) },
            select: { erpId: true },
          })
        ).map((m) => m.erpId),
      );

      for (const mv of data) {
        const ts = mv.createdAt ? new Date(mv.createdAt) : null;
        if (ts && (!maxTs || ts > maxTs)) maxTs = ts;
        const seq = mv.seq != null && mv.seq !== '' ? Number(mv.seq) : NaN;
        if (Number.isFinite(seq) && (maxSeq === null || seq > maxSeq)) maxSeq = seq;
        if (seen.has(mv.id)) continue;
        try {
          await this.mirrorMovement(mv, store);
          await this.movementRetries.delete({ erpId: mv.id });
          n += 1;
        } catch (err) {
          // One unmirrorable movement must NOT stop the rest. It is parked, not
          // dropped: the usual cause is a SKU the catalogue has not synced yet,
          // which the next item sync fixes and the next run then applies.
          skipped += 1;
          await this.parkUnmirroredMovement(mv, store, err);
        }
      }
      if (data.length < 100) break;
      page += 1;
      if (page > 100) break; // safety cap (10k movements / run)
    }

    if (maxTs || maxSeq !== null) {
      const c = cursor ?? this.cursors.create({ entity });
      if (maxTs) c.updatedSince = maxTs;
      if (maxSeq !== null) c.seqCursor = String(maxSeq);
      await this.cursors.save(c);
    }
    return { count: n, skipped };
  }

  /** Try the store's parked movements again; returns how many landed. */
  private async retryUnmirroredMovements(store: string): Promise<number> {
    const parked = await this.movementRetries.find({
      where: { store },
      order: { firstFailedAt: 'ASC' },
      take: MOVEMENT_RETRY_BATCH,
    });
    let n = 0;
    for (const row of parked) {
      const already = await this.idmap.findOne({ where: { entity: 'movement', erpId: row.erpId } });
      if (already) {
        await this.movementRetries.delete({ erpId: row.erpId });
        continue;
      }
      try {
        await this.mirrorMovement(row.payload as unknown as ErpMovement, store);
        await this.movementRetries.delete({ erpId: row.erpId });
        n += 1;
      } catch (err) {
        row.attempts += 1;
        row.lastError = err instanceof Error ? err.message : String(err);
        row.lastTriedAt = new Date();
        await this.movementRetries.save(row);
      }
    }
    if (n > 0) this.logger.log(`Mirrored ${n} previously parked ERP movement(s) for store ${store}`);
    return n;
  }

  private async parkUnmirroredMovement(mv: ErpMovement, store: string, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.warn(
      `Parked ERP movement ${mv.id} (${mv.skuCode ?? 'no sku'}) for store ${store} ` +
        `until it can be mirrored: ${message}`,
    );
    const existing = await this.movementRetries.findOne({ where: { erpId: mv.id } });
    if (existing) {
      existing.attempts += 1;
      existing.lastError = message;
      existing.lastTriedAt = new Date();
      await this.movementRetries.save(existing);
      return;
    }
    await this.movementRetries.save(
      this.movementRetries.create({
        erpId: mv.id,
        store,
        payload: mv as unknown as Record<string, unknown>,
        lastError: message,
      }),
    );
  }

  /**
   * ERP SKU code → the cash-van POOL its stock belongs to.
   *
   * The variant's own unit comes first: `item_units.erp_sku_code` (written by
   * upsertProductItem) is the only thing that can tell أحمر from أزرق. Both
   * resolve to the same item through every other route, and dropping them into
   * the same pool is precisely the bug this spec exists to fix.
   *
   * Then the direct hit — the SKU that became the item itself — and finally the
   * id-map, which carries a row per unit-SKU pointing at the grouped item. That
   * last one is the fallback for a SKU whose unit has not been re-synced yet: it
   * lands in the base pool, which is exactly today's behaviour.
   */
  /**
   * READ-ONLY stock drift detector — the safe first step of the ERP sync rework
   * (docs/PLAN-erp-sync-reconciliation.md §7).
   *
   * Pulls the ERP's absolute snapshot (GET /van/stock, the source of truth) and
   * compares it, per (store, item, pool), against cash-van's computed on-hand
   * (the item_balance view). Reports where the two disagree and by how much.
   *
   * It writes NOTHING. Its only jobs are to quantify the drift you can see in the
   * field, and to exercise /van/stock at a realistic page cadence so we know the
   * rate-limit behaviour BEFORE any reconciliation is built against it — the exact
   * thing that sank the previous snapshot attempt (migration DropErpStockSnapshot).
   *
   * Unit basis: /van/stock.quantity and the movement feed's quantityChanged are
   * BOTH base units, and the mirror stores base pieces into item_balance, so the
   * comparison is direct — no unit conversion, which is where false drift hides.
   * The resolver is the SAME one the mirror uses, so the mapping matches reality.
   */
  async computeStockDrift(): Promise<{
    checkedAt: string;
    erpRowsFetched: number;
    /** Rows the ERP reported as existing. Short of erpRowsFetched → partial read. */
    erpRowsReported: number;
    /** True when every row the ERP reported was actually fetched. */
    complete: boolean;
    poolsCompared: number;
    driftedPools: number;
    absTotalDrift: number;
    /** ERP skus that map to no local item — a mapping gap, not a quantity gap. */
    unresolvedSkus: number;
    /** ERP warehouse names with no cash-van store of that name. */
    unmatchedWarehouses: string[];
    rows: Array<{
      storeNumber: string;
      storeName: string;
      itemNumber: string;
      itemName: string | null;
      stockUnitCode: string;
      erpQty: number;
      localQty: number;
      delta: number;
    }>;
  }> {
    // 1. Map ERP warehouse NAME → cash-van store number. /van/stock returns a
    //    name, not the code; cash-van pulled these warehouses from the ERP, so
    //    the names line up. Unmatched names are surfaced, never silently dropped.
    const stores = await this.whs.find();
    const storeFor = await this.erpStoreResolver(stores);

    // 2. Pull the whole ERP snapshot, page by page.
    type VanStockRow = {
      skuId?: string | null;
      skuCode: string;
      warehouseId?: string | null;
      warehouseName: string;
      quantity: number;
    };
    const erpByPool = new Map<string, number>(); // key: store|item|unit → base qty
    let erpRowsFetched = 0;
    let unresolvedSkus = 0;
    const unmatchedWarehouses = new Set<string>();
    let erpTotalReported = 0;
    {
      let data: VanStockRow[];
      let total: number;
      try {
        ({ data, total } = await this.erp.listAll<VanStockRow>('van/stock'));
      } catch (e) {
        // Unreachable/misconfigured ERP, or /van/stock not exposed — a clear
        // operator message beats a raw 500. This is read-only, so nothing is
        // half-done to unwind.
        throw new ServiceUnavailableException(
          `Could not read the ERP stock snapshot (GET /van/stock): ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
      // Rows repeated means other rows are missing: correcting against this
      // would wipe real stock in one store and double it in another.
      if (repeatedStockRows(data) > 0) throw new ServiceUnavailableException(UNSTABLE_SNAPSHOT_MESSAGE);
      erpTotalReported = total;
      for (const r of data) {
        erpRowsFetched += 1;
        const store = storeFor(r);
        if (!store) {
          if (r.warehouseName) unmatchedWarehouses.add(r.warehouseName);
          continue;
        }
        const target = await this.resolveStockTarget(r.skuCode);
        if (!target) {
          unresolvedSkus += 1;
          continue;
        }
        const key = `${store.number}|${target.itemNumber}|${target.stockUnitCode}`;
        erpByPool.set(key, (erpByPool.get(key) ?? 0) + (Number(r.quantity) || 0));
      }
    }

    // 3. cash-van's computed on-hand per pool, from the item_balance view.
    const localRows: Array<{
      stock_number: string;
      item_number: string;
      item_name: string | null;
      stock_unit_code: string;
      qty: string;
    }> = await this.dataSource.query(
      `SELECT stock_number, item_number, MAX(item_name) AS item_name,
              stock_unit_code, SUM(qty)::numeric(14,3) AS qty
         FROM item_balance
        GROUP BY stock_number, item_number, stock_unit_code`,
    );
    const localByPool = new Map<string, { qty: number; itemName: string | null }>();
    for (const r of localRows) {
      localByPool.set(`${r.stock_number}|${r.item_number}|${r.stock_unit_code}`, {
        qty: Number(r.qty) || 0,
        itemName: r.item_name,
      });
    }
    const storeName = new Map<string, string>();
    for (const w of stores) storeName.set(w.whNumber, w.whName);

    // 4. Compare every pool present on EITHER side. A pool the ERP has and
    //    cash-van does not (localQty 0) is drift too, and vice-versa.
    const keys = new Set<string>([...erpByPool.keys(), ...localByPool.keys()]);
    const rows: Array<{
      storeNumber: string;
      storeName: string;
      itemNumber: string;
      itemName: string | null;
      stockUnitCode: string;
      erpQty: number;
      localQty: number;
      delta: number;
    }> = [];
    let absTotalDrift = 0;
    for (const key of keys) {
      const [storeNumber, itemNumber, stockUnitCode] = key.split('|');
      // Only compare pools whose store we actually mapped to the ERP snapshot —
      // a store the ERP key cannot see would otherwise read as "all local, no ERP".
      if (!erpByPool.has(key) && !storeName.get(storeNumber)?.trim()) {
        continue;
      }
      const erpQty = erpByPool.get(key) ?? 0;
      const local = localByPool.get(key);
      const localQty = local?.qty ?? 0;
      const delta = Math.round((erpQty - localQty) * 1000) / 1000;
      if (delta === 0) continue;
      absTotalDrift += Math.abs(delta);
      rows.push({
        storeNumber,
        storeName: storeName.get(storeNumber) ?? storeNumber,
        itemNumber,
        itemName: local?.itemName ?? null,
        stockUnitCode,
        erpQty,
        localQty,
        delta,
      });
    }
    rows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

    return {
      checkedAt: new Date().toISOString(),
      erpRowsFetched,
      poolsCompared: keys.size,
      driftedPools: rows.length,
      absTotalDrift: Math.round(absTotalDrift * 1000) / 1000,
      unresolvedSkus,
      unmatchedWarehouses: [...unmatchedWarehouses],
      /**
       * Whether the snapshot that produced this is the WHOLE snapshot.
       *
       * Everything here reads an absent pool as "the ERP holds none", which is
       * only true if every row was actually fetched. It was not: the pager asked
       * for 200 rows against a server that caps at 100 and stopped halfway, so
       * half the ERP's stock looked like zero. Anything that WRITES off the back
       * of this must refuse when it is false.
       */
      complete: erpRowsFetched >= erpTotalReported,
      erpRowsReported: erpTotalReported,
      rows,
    };
  }

  /**
   * Make cash-van's van stock equal the ERP's, whatever it currently says.
   *
   * WHY THIS HAS TO EXIST. Cash-van stores no stock figure — `item_balance` is a
   * VIEW that SUMS every movement ever applied, and those movements arrive from
   * the ERP through a feed that can drop rows: a movement naming a SKU the
   * catalogue has not synced yet is logged and skipped while the cursor moves
   * past it, so it is never seen again. Every loss is permanent and nothing ever
   * corrects it. Close a van and reload it from an ERP template and the two
   * sides disagree from then on.
   *
   * WHAT THIS DOES. Reads the ERP's absolute snapshot (GET /van/stock — the book
   * of record), compares it pool by pool with what cash-van computes, and posts
   * ONE correcting voucher per store for the difference. After it runs the two
   * agree exactly. It is not a smarter feed; it is the truth-up the feed has
   * never had.
   *
   * WHY IT IS SAFE THIS TIME. A `/van/stock` reconciliation existed once and was
   * removed (migration DropErpStockSnapshot) for double-counting. Three things
   * are different:
   *
   *  - **The feed is drained first.** Corrections are computed against a
   *    cash-van that has already applied everything the ERP has published, so
   *    the difference is real drift and not a movement still in the post.
   *  - **Nothing may be in flight the other way.** A van sale sitting in the
   *    outbox has not reached the ERP, so the ERP's snapshot is legitimately
   *    behind — correcting to it would erase the sale. Any store with unsent
   *    documents is skipped and said so, not guessed at.
   *  - **It corrects TO an absolute figure, so it converges.** The old version
   *    fed correction deltas into the same ledger the feed was filling, and
   *    errors accumulated. This one measures the gap again from scratch every
   *    run: if a movement is ever counted twice, the next run sees the surplus
   *    and removes it. Repetition heals rather than compounds.
   *
   * THE ONE GAP LEFT. A movement created in the seconds between the drain and
   * the snapshot read is inside the snapshot AND will be pulled again by the
   * next feed run. Closing that needs a watermark the ERP does not expose yet
   * (docs/PLAN-erp-sync-reconciliation.md §5.1). Until it does, that residue is
   * bounded by the length of one snapshot read and is removed by the next
   * reconciliation — which is the whole point of correcting to an absolute.
   *
   * The correcting voucher is written straight to the ledger, exactly as a
   * mirrored ERP movement is, so it raises no posted event and can never be
   * pushed back — it describes stock the ERP already has.
   */
  async reconcileStockToErp(
    opts: { dryRun?: boolean } = {},
  ): Promise<StockReconcileResult> {
    if (opts.dryRun) return this.reconcileStockOnce(opts);
    if (this.reconciling) {
      throw new ConflictException(
        'Van stock is already being matched to the ERP. Wait a minute for it to finish, then refresh Stock Balances.',
      );
    }
    this.reconciling = true;
    try {
      return await this.reconcileStockOnce(opts);
    } finally {
      this.reconciling = false;
    }
  }

  private async reconcileStockOnce(
    opts: { dryRun?: boolean },
  ): Promise<StockReconcileResult> {
    const cfg = await this.settings.getErpConfig();
    if (!cfg.enabled) {
      throw new ServiceUnavailableException('The ERP connection is turned off.');
    }

    // 1. Apply everything the ERP has already published. Skipping this would
    //    read a movement that is merely late as though it were drift.
    if (!opts.dryRun) await this.pullAllMovements();
    const [{ t0 }]: Array<{ t0: Date }> = await this.dataSource.query(`SELECT now() AS t0`);

    // 2. Measure. Same detector the drift report uses — one implementation of
    //    "what do the two sides disagree about", so the report and the fix can
    //    never describe different numbers.
    const drift = await this.computeStockDrift();

    // 3. The snapshot has to be WHOLE, because every pool missing from it is
    //    about to be read as "the ERP holds none of this" and corrected to zero.
    //
    //    An empty snapshot is the obvious case — believing it would empty every
    //    van at once. A PARTIAL one is the dangerous case, because it looks
    //    entirely healthy: the pager asked for 200 rows from a server that caps
    //    at 100 and stopped at half, so half the catalogue read as zero and was
    //    duly zeroed. Half right, half zero. The pager is fixed; this makes sure
    //    that a short read can never again be mistaken for an empty warehouse.
    if (drift.erpRowsFetched === 0) {
      throw new ServiceUnavailableException(
        'The ERP returned an empty stock snapshot. Refusing to reconcile — ' +
          'treating that as "everything is zero" would empty every van.',
      );
    }
    if (!drift.complete) {
      throw new ServiceUnavailableException(
        `The ERP stock snapshot came back short — ${drift.erpRowsFetched} of ` +
          `${drift.erpRowsReported} rows. Refusing to reconcile: every item in the ` +
          'missing part would be read as zero stock and emptied.',
      );
    }

    // 4. Which stores have documents still on their way to the ERP. For those,
    //    the ERP's figure is behind by definition and is not something to
    //    correct towards.
    if (!opts.dryRun) await this.pullAllMovements();
    const blocked = await this.storesWithUnsentDocuments(t0);

    const byStore = new Map<string, typeof drift.rows>();
    for (const r of drift.rows) {
      const list = byStore.get(r.storeNumber) ?? [];
      list.push(r);
      byStore.set(r.storeNumber, list);
    }

    const applied: StockReconcileStore[] = [];
    const skipped: StockReconcileSkip[] = [];

    for (const [storeNumber, rows] of byStore) {
      const reason = blocked.get(storeNumber);
      if (reason) {
        skipped.push({ storeNumber, poolsDrifted: rows.length, reason });
        continue;
      }
      const corrections: StockCorrection[] = [];
      for (const r of rows) {
        const unit = await this.correctionUnit(r.itemNumber, r.stockUnitCode);
        if (!unit) {
          // The pool exists in the balance view but its unit cannot be resolved
          // back to an item_unit — correcting it would post a line that breaks
          // the qty invariant. Report it rather than write something wrong.
          skipped.push({
            storeNumber,
            poolsDrifted: 1,
            reason: `no unit for ${r.itemNumber} / ${r.stockUnitCode || 'base'}`,
          });
          continue;
        }
        corrections.push({ row: r, ...unit });
      }
      if (corrections.length === 0) continue;

      const voucherNumber = opts.dryRun
        ? null
        : await this.postStockCorrection(storeNumber, corrections);

      applied.push({
        storeNumber,
        storeName: rows[0]?.storeName ?? storeNumber,
        voucherNumber,
        pools: corrections.length,
        // What the correction moves in total, both ways, as a size — the number
        // that says how far apart the two sides had drifted.
        absQtyCorrected:
          Math.round(corrections.reduce((n, c) => n + Math.abs(c.row.delta), 0) * 1000) / 1000,
      });
    }

    if (!opts.dryRun && applied.length > 0) {
      this.events.emit('stock.changed', { reason: 'erp.stock.reconciled' });
    }

    return {
      dryRun: Boolean(opts.dryRun),
      checkedAt: drift.checkedAt,
      erpRowsFetched: drift.erpRowsFetched,
      erpRowsReported: drift.erpRowsReported,
      poolsCompared: drift.poolsCompared,
      poolsDrifted: drift.driftedPools,
      unresolvedSkus: drift.unresolvedSkus,
      unmatchedWarehouses: drift.unmatchedWarehouses,
      applied,
      skipped,
    };
  }

  /**
   * Stores holding documents cash-van has not managed to send yet, and why that
   * blocks them.
   *
   * A pending or failed outbox row is a sale, return or transfer the ERP has not
   * seen. Its stock has already left the van here and has not left it there, so
   * the ERP reads high — and a reconciliation would faithfully put the goods
   * back on a van that no longer has them. The van whose document it is gets
   * left alone until the queue drains.
   *
   * A queued document whose store cannot be determined blocks EVERY store: the
   * one thing worse than skipping a van is correcting the wrong one.
   */
  private async storesWithUnsentDocuments(since?: Date): Promise<Map<string, string>> {
    // Every store a queued document touches: a transfer moved stock at BOTH ends
    // here and at neither end in the ERP. And a dead letter is the most unsent
    // document of all — it was left out, so a reconciliation read the sale it
    // stands for as drift and put the goods back on a van that no longer had them.
    const rows: Array<{ store_number: string | null; n: string }> = await this.dataSource.query(
      `SELECT s.store_number, COUNT(DISTINCT o.ref)::text AS n
         FROM erp_outbox o
         LEFT JOIN voucher_transactions vt ON vt.voucher_number = o.ref
         LEFT JOIN LATERAL (
           VALUES (vt.store_number), (vt.from_store_number), (vt.to_store_number)
         ) AS s(store_number) ON TRUE
        WHERE (o.status IN ('pending', 'failed', 'dead_letter')
               OR ($1::timestamptz IS NOT NULL
                   AND o.updated_at >= $1::timestamptz - interval '1 minute'))
          -- Only what moves stock. A queued customer or collection has no store,
          -- and read as "unattributed" it held back every van at once.
          AND o.kind IN ('SALE_INVOICE', 'SALES_RETURN', 'STOCK_ADJUSTMENT', 'STOCK_TRANSFER')
          AND (s.store_number IS NOT NULL OR vt.voucher_number IS NULL)
        GROUP BY s.store_number`,
      [since ?? null],
    );
    const blocked = new Map<string, string>();
    let unattributed = 0;
    for (const r of rows) {
      if (!r.store_number) {
        unattributed += Number(r.n) || 0;
        continue;
      }
      blocked.set(
        r.store_number,
        `${r.n} document(s) still on their way to the ERP — reconciling now would erase them`,
      );
    }
    if (since) {
      const moved: Array<{ store_number: string; n: string }> = await this.dataSource.query(
        `SELECT store_number, COUNT(*)::text AS n
           FROM stock_movements
          WHERE COALESCE(voucher_number, '') NOT LIKE 'ERP-RECON-%'
            AND created_at >= CASE
                  WHEN COALESCE(voucher_number, '') LIKE 'ERP-MV-%' THEN $1::timestamptz
                  ELSE $1::timestamptz - interval '1 minute'
                END
          GROUP BY store_number`,
        [since],
      );
      for (const r of moved) {
        if (blocked.has(r.store_number)) continue;
        blocked.set(
          r.store_number,
          `stock moved ${r.n} time(s) while the ERP was being read — it will be matched on the next run`,
        );
      }
    }
    if (unattributed > 0) {
      for (const s of await this.allStoreCodes()) {
        if (!blocked.has(s)) {
          blocked.set(
            s,
            `${unattributed} queued document(s) could not be traced to a store — ` +
              'every store is held back rather than risk correcting the wrong one',
          );
        }
      }
    }
    return blocked;
  }

  /**
   * The item_unit a pool belongs to, so a correction line carries the same
   * unit shape the rest of the ledger does.
   *
   * A blank stock unit is the item's own base pool, which owns no item_unit row.
   * A named one is a variant that holds its own stock.
   */
  private async correctionUnit(
    itemNumber: string,
    stockUnitCode: string,
  ): Promise<{ itemUnitId: string | null; unitBaseQty: number } | null> {
    if (!stockUnitCode) return { itemUnitId: null, unitBaseQty: 1 };
    const rows: Array<{ id: string; qty: string }> = await this.dataSource.query(
      `SELECT iu.id, iu.qty
         FROM item_units iu
         JOIN item_cart ic ON ic.id = iu.item_id
         JOIN units u      ON u.id = iu.unit_id
        WHERE ic.item_number = $1 AND u.code = $2
        -- The variant row first; but a pool whose row is no longer a variant
        -- (its SKU turned out to be the base) still holds stock, and has to be
        -- corrected to zero through that same row or it is stranded.
        ORDER BY iu.is_stock_unit DESC
        LIMIT 1`,
      [itemNumber, stockUnitCode],
    );
    const row = rows[0];
    if (!row) return null;
    return { itemUnitId: row.id, unitBaseQty: Math.max(1, Number(row.qty) || 1) };
  }

  /**
   * Write one store's correction as a single posted voucher.
   *
   * Both directions in one document on purpose: this is one act of reconciliation
   * at one instant, and splitting it into an IN and an OUT would make it look
   * like two unrelated stock events in the history. `item_balance` reads the
   * from/to store columns and not the kind, so a line's sign is carried by which
   * of the two it fills.
   *
   * Written directly, like a mirrored movement, so no posted event fires and the
   * outbox never sees it — it describes stock the ERP already holds, and pushing
   * it back would apply the difference to the ERP a second time.
   */
  private async postStockCorrection(
    storeNumber: string,
    corrections: StockCorrection[],
  ): Promise<string> {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const voucherNumber = `ERP-RECON-${storeNumber}-${stamp}`;
    const header = this.headers.create({
      voucherNumber,
      // An adjustment either way: the balance view takes the direction from the
      // line, so the header names the act rather than a direction.
      transKind: 'IN',
      userCode: 'admin',
      referenceVoucherNumber: null,
      inDate: new Date(),
      total: '0',
      totalTax: '0',
      netTotal: '0',
      totalDiscountValue: '0',
      totalDiscountPercentage: '0',
      isPosted: true,
      isEdit: false,
    });
    const txns = corrections.map((c) => {
      const into = c.row.delta > 0; // ERP has more than we do → put it back on
      const abs = Math.abs(c.row.delta);
      return this.txns.create({
        voucherNumber,
        itemNumber: c.row.itemNumber,
        itemName: c.row.itemName ?? c.row.itemNumber,
        transKind: into ? 'IN' : 'OUT',
        storeNumber,
        fromStoreNumber: into ? null : storeNumber,
        toStoreNumber: into ? storeNumber : null,
        itemQty: String(abs),
        unitPrice: '0',
        qtyOfUnit: String(abs / c.unitBaseQty),
        unitBaseQty: c.unitBaseQty,
        stockUnitCode: c.row.stockUnitCode,
        itemUnitId: c.itemUnitId,
        signedQty: String(into ? abs : -abs),
        taxPercentage: '0',
        discountPercentage: '0',
        discountValue: '0',
        total: '0',
        netTotal: '0',
      });
    });
    // One transaction: a header with no lines is a voucher that corrects nothing
    // and blocks the number for ever.
    await this.dataSource.transaction(async (em) => {
      await em.getRepository(VoucherHeader).save(header);
      await em.getRepository(VoucherTransaction).save(txns);
    });
    this.logger.log(
      `Stock reconciled for store ${storeNumber}: ${corrections.length} pool(s) corrected ` +
        `to the ERP snapshot (${voucherNumber})`,
    );
    return voucherNumber;
  }

  /**
   * Live on-hand quantities read straight from the ERP's absolute snapshot
   * (GET /van/stock — the book of record), NOT from cash-van's summed-delta
   * item_balance view. Same pool shape as item_balance so the UI can swap the
   * source: one row per (store, item, stock unit) with the ERP's quantity.
   *
   * Targeted mode (itemNumbers given) resolves those items' ERP sku codes and
   * pulls only their rows — one cheap call per sku, no full-catalogue scan.
   * Broad mode (no itemNumbers) paginates the whole snapshot. `stockNumber`
   * narrows to one store. Returns a { source, reason, asOf } envelope so callers
   * can label a live figure vs. a gap without inferring it from an empty list.
   */
  /**
   * Live ERP on-hand as a lookup for OVERLAYING onto locally-computed balance
   * rows, so an ERP in/out/transfer reflects on the dashboard immediately rather
   * than waiting for the summed-delta `item_balance` view to catch up. Key is
   * `${stockNumber}|${itemNumber}|${stockUnitCode}` — the same pool shape the
   * views use.
   *
   * `live` is false when the ERP is off or unreachable, in which case callers keep
   * their local qty (a dashboard must never break on an ERP outage). A key that is
   * PRESENT carries the ERP's authoritative number. A key that is ABSENT while
   * `live` is true is intentionally left to the caller: the ERP feed omits zero
   * pools, and an unmapped item must not be misread as zero — so the safe default
   * at every call site is "keep the local value on a miss".
   */
  async liveErpQtyIndex(opts: {
    itemNumbers?: string[];
    stockNumber?: string;
  }): Promise<{ live: boolean; asOf: string | null; qty: Map<string, number> }> {
    const res = await this.liveErpStock(opts);
    const qty = new Map<string, number>();
    for (const r of res.rows) {
      qty.set(`${r.stockNumber}|${r.itemNumber}|${r.stockUnitCode}`, r.quantity);
    }
    return { live: res.source === 'erp', asOf: res.asOf, qty };
  }

  /**
   * Store numbers that are salesmen's vans (`rep.van_id → warehouse`). A van's
   * on-hand must stay on the LOCAL ledger, which drops the instant the salesman
   * sells; overlaying live ERP there would lag his own un-synced sales and risk
   * overselling. Warehouse/main-store on-hand has no such issue — the ERP owns it.
   */
  async vanStoreNumbers(): Promise<Set<string>> {
    const rows: Array<{ n: string }> = await this.dataSource.query(
      `SELECT DISTINCT w.wh_number AS n
         FROM warehouses w
         JOIN reps r ON r.van_id = w.id
        WHERE r.van_id IS NOT NULL AND w.wh_number IS NOT NULL`,
    );
    return new Set(rows.map((r) => r.n));
  }

  async liveErpStock(opts: {
    itemNumbers?: string[];
    stockNumber?: string;
  }): Promise<{
    source: 'erp' | 'unavailable';
    reason: string | null;
    asOf: string | null;
    rows: Array<{
      stockNumber: string;
      storeName: string;
      itemNumber: string;
      stockUnitCode: string;
      quantity: number;
    }>;
  }> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) {
      return { source: 'unavailable', reason: 'erp_off', asOf: null, rows: [] };
    }

    // ERP warehouse NAME → cash-van store. /van/stock returns the name, not the
    // code; cash-van pulled these warehouses from the ERP, so the names line up.
    const stores = await this.whs.find();
    const storeFor = await this.erpStoreResolver(stores);

    // Callers that name items (approval availability, transfer, stock report)
    // get the pools filtered to these AFTER mapping — never by a per-sku ERP
    // query, which is the part that broke.
    const itemSet = new Set(opts.itemNumbers?.filter(Boolean) ?? []);

    type VanStockRow = {
      skuId?: string | null;
      skuCode: string;
      warehouseId?: string | null;
      warehouseName: string;
      quantity: number;
    };
    const erpRows: VanStockRow[] = [];
    try {
      // ALWAYS pull the broad snapshot and map it the way the dashboard and the
      // drift report do (resolveStockTarget: ERP sku → cash-van item). The old
      // targeted mode queried van/stock?skuCode=<item_units.erp_sku_code>, and a
      // stale or blank code there returned NOTHING — the item then read as "0
      // available", which disabled stock-request approval and blanked the
      // transfer + stock views even though the stock exists (drift shows
      // unresolvedSkus:0, i.e. the broad mapping resolves every row). Filtering
      // the mapped result by itemSet below keeps the one path that resolves.
      // Every page, counted by rows RECEIVED — see ErpHttpClient.listAll. The
      // loop here asked for 200 against a server that caps at 100 and then
      // stopped at `page * 200 >= total`, so it saw about half the snapshot and
      // every pool in the other half kept its stale local figure.
      const all = await this.erp.listAll<VanStockRow>('van/stock');
      erpRows.push(...all.data);
    } catch {
      return { source: 'unavailable', reason: 'fetch_failed', asOf: null, rows: [] };
    }
    // A repeated row means others are missing - show a gap, not a wrong figure.
    if (repeatedStockRows(erpRows) > 0) {
      this.logger.warn(UNSTABLE_SNAPSHOT_MESSAGE);
      return { source: 'unavailable', reason: 'unstable_snapshot', asOf: null, rows: [] };
    }

    // Aggregate ERP rows into cash-van pools (store | item | stock unit).
    const byPool = new Map<string, { store: { number: string; name: string }; itemNumber: string; stockUnitCode: string; qty: number }>();
    for (const r of erpRows) {
      const store = storeFor(r);
      if (!store) continue;
      if (opts.stockNumber && store.number !== opts.stockNumber) continue;
      const target = await this.resolveStockTarget(r.skuCode);
      if (!target) continue;
      // Requested-items filter (targeted callers) — applied on the RESOLVED
      // cash-van item, so it never depends on the ERP sku code matching.
      if (itemSet.size > 0 && !itemSet.has(target.itemNumber)) continue;
      const key = `${store.number}|${target.itemNumber}|${target.stockUnitCode}`;
      const cur = byPool.get(key);
      if (cur) cur.qty += Number(r.quantity) || 0;
      else byPool.set(key, {
        store,
        itemNumber: target.itemNumber,
        stockUnitCode: target.stockUnitCode,
        qty: Number(r.quantity) || 0,
      });
    }

    const rows = [...byPool.values()].map((p) => ({
      stockNumber: p.store.number,
      storeName: p.store.name,
      itemNumber: p.itemNumber,
      stockUnitCode: p.stockUnitCode,
      quantity: Math.round(p.qty * 1000) / 1000,
    }));
    return { source: 'erp', reason: null, asOf: new Date().toISOString(), rows };
  }

  private async resolveStockTarget(skuCode: string | null): Promise<StockTarget | null> {
    if (!skuCode) return null;
    const iu = await this.itemUnits.findOne({
      where: { erpSkuCode: skuCode },
      relations: { unit: true, item: true },
    });
    // A unit row that claims the item's OWN base SKU is a leftover from an
    // earlier shape of the product (upsertProductItem clears it). It is not a
    // variant: SKU 442 of item 442 is the item itself, and routing it to that
    // row's pool sent all of item 442's stock into a pool the base "حبة" never
    // reads — the base unit showed 0 while a second "حبة" held 2,105.
    if (iu?.item?.itemNumber && iu.item.itemNumber !== skuCode) {
      return {
        itemNumber: iu.item.itemNumber,
        itemUnitId: iu.id,
        // A packaging unit converts into the item's base pool; only a variant
        // owns one of its own.
        stockUnitCode: iu.isStockUnit ? iu.unit?.code ?? '' : '',
        unitBaseQty: Math.max(1, iu.qty),
      };
    }
    const direct = await this.items.findOne({ where: { itemNumber: skuCode } });
    if (direct) {
      return {
        itemNumber: direct.itemNumber,
        itemUnitId: null,
        stockUnitCode: '',
        unitBaseQty: 1,
      };
    }
    const mapped = await this.idmap.findOne({
      where: { entity: 'item', erpCode: skuCode },
    });
    if (!mapped?.localId) return null;
    return {
      itemNumber: mapped.localId,
      itemUnitId: null,
      stockUnitCode: '',
      unitBaseQty: 1,
    };
  }

  /** ERP movement `type` (+ sign) → cash-van voucher kind, preserving the kind. */
  private classifyKind(type: string | null, qty: number): string {
    const t = (type ?? '').toLowerCase();
    if (t.includes('sale')) return 'SALE';
    if (t.includes('return')) return 'RETURN';
    if (t.includes('transfer')) return 'TRANSFER';
    if (t.includes('out')) return 'OUT';
    if (t.includes('in') || t.includes('purchase') || t.includes('receipt') || t.includes('initial'))
      return 'IN';
    return qty > 0 ? 'IN' : 'OUT';
  }

  /**
   * Create a real, stock-affecting cash-van voucher mirroring one ERP movement.
   *
   * ALL THREE WRITES IN ONE TRANSACTION. They were separate, and the failure
   * mode was nasty: the header saved, the line failed its item_cart foreign key,
   * and the id-map that marks the movement as done never ran. That left an
   * orphan voucher with no lines, so the next sync retried the same movement,
   * collided on uq_voucher_headers_voucher_number, and wedged the batch
   * permanently. A partial mirror must roll back to nothing.
   */
  private async mirrorMovement(mv: ErpMovement, store: string): Promise<void> {
    const qty = Number(mv.quantityChanged) || 0;
    if (qty === 0) return; // cost-only / no stock effect
    const into = qty > 0; // positive → stock enters this warehouse
    const abs = Math.abs(qty);
    const kind = this.classifyKind(mv.type, qty);
    const voucherNumber = `ERP-MV-${mv.id}`;

    // A movement names a SKU; cash-van groups every SKU of a product onto ONE
    // item with a pool per variant. So the SKU code is neither an item number
    // nor, on its own, enough — resolve it to the pool it moves. Reading
    // mv.skuCode as an item number worked only for whichever SKU happened to be
    // the base, and every other unit's movement died on the item_cart foreign
    // key; resolving only as far as the item made all six colours share one
    // pool, which is just as unusable to a rep picking a colour.
    const target = await this.resolveStockTarget(mv.skuCode);
    if (!target) {
      throw new Error(
        `No cash-van item for ERP SKU "${mv.skuCode ?? '(none)'}" — ` +
          'the item catalogue has not synced this product yet.',
      );
    }
    const itemNumber = target.itemNumber;
    const item = await this.items.findOne({ where: { itemNumber } });

    const header = this.headers.create({
      voucherNumber,
      transKind: kind,
      userCode: 'admin',
      referenceVoucherNumber: null,
      inDate: mv.createdAt ? new Date(mv.createdAt) : new Date(),
      total: '0',
      totalTax: '0',
      netTotal: '0',
      totalDiscountValue: '0',
      totalDiscountPercentage: '0',
      isPosted: true,
      isEdit: false,
    });
    // from/to stores drive the item_balance view — set the van's side by sign.
    const txn = this.txns.create({
      voucherNumber,
      itemNumber,
      itemName: item?.name ?? itemNumber,
      transKind: kind,
      storeNumber: store,
      fromStoreNumber: into ? null : store,
      toStoreNumber: into ? store : null,
      itemQty: String(abs),
      unitPrice: '0',
      // The ERP ledger is ALREADY in base pieces — a packaging line is
      // multiplied into them at posting (purchasing/actions.ts, receivePO) — so
      // item_qty stays `abs` and qty_of_unit is what those pieces are in the
      // resolved unit, keeping the entity's invariant
      // item_qty = qty_of_unit × unit_base_qty. For a variant the factor is 1
      // and all three are the same number.
      qtyOfUnit: String(abs / target.unitBaseQty),
      unitBaseQty: target.unitBaseQty,
      // The pool this movement lands in. Without it every colour's stock piled
      // into the item's base pool and the six colours were indistinguishable.
      stockUnitCode: target.stockUnitCode,
      itemUnitId: target.itemUnitId,
      signedQty: String(into ? abs : -abs),
      taxPercentage: '0',
      discountPercentage: '0',
      discountValue: '0',
      total: '0',
      netTotal: '0',
    });
    await this.dataSource.transaction(async (em) => {
      await em.getRepository(VoucherHeader).save(header);
      await em.getRepository(VoucherTransaction).save(txn);
      await em.getRepository(ErpIdMap).save(
        em.getRepository(ErpIdMap).create({
          entity: 'movement',
          erpId: mv.id,
          erpCode: mv.skuCode ?? null,
          localId: voucherNumber,
        }),
      );
    });
  }

  private async runEntity(
    entity: string,
    fn: () => Promise<EntityRunOutcome>,
  ): Promise<SyncEntityResult> {
    // Refuse rather than queue: a second concurrent run of the same entity races
    // the first on the same cursor and the same rows.
    if (this.inFlight.has(entity)) {
      return {
        entity,
        count: 0,
        status: 'skipped',
        error: 'already running',
      };
    }
    this.inFlight.add(entity);
    const startedAt = Date.now();
    // Marked BEFORE the work so the dashboard shows a step as running while it
    // runs — the sweep's slow steps used to look untouched for minutes, which is
    // indistinguishable from a sweep that never started.
    await this.markRunning(entity);
    try {
      const outcome = await fn();
      const count = typeof outcome === 'number' ? outcome : outcome.count;
      const skipped = typeof outcome === 'number' ? 0 : outcome.skipped ?? 0;
      const durationMs = Date.now() - startedAt;
      await this.saveCursor(entity, 'ok', count, null, { skipped, durationMs });
      if (skipped > 0) {
        this.logger.warn(`ERP sync ${entity}: ${count} applied, ${skipped} skipped`);
      }
      return { entity, count, skipped, durationMs, status: 'ok' };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const durationMs = Date.now() - startedAt;
      this.logger.warn(`ERP sync ${entity} failed after ${durationMs}ms: ${error}`);
      await this.saveCursor(entity, 'failed', 0, error, { skipped: 0, durationMs });
      return { entity, count: 0, status: 'failed', durationMs, error };
    } finally {
      this.inFlight.delete(entity);
    }
  }

  /** Flag an entity as in-progress without disturbing its last successful count. */
  private async markRunning(entity: string): Promise<void> {
    try {
      const c = (await this.cursors.findOne({ where: { entity } })) ??
        this.cursors.create({ entity });
      c.lastStatus = 'running';
      c.lastError = null;
      await this.cursors.save(c);
    } catch {
      // Status is cosmetic; never let it stop the pull it is describing.
    }
  }

  /**
   * Pull ERP warehouses → upsert cash-van stores. Every VAN warehouse also
   * gets a local salesman (rep + login user) provisioned if none exists yet, so
   * a salesman created in the ERP reflects to the dashboard (two-way with
   * RepsService.create, which pushes the other direction).
   */
  private async pullWarehouses(): Promise<number> {
    // Every page. One call for `pageSize: 200` returned the first 100 warehouses
    // and nothing said the rest existed — and a store that is not on this list
    // cannot be matched to an ERP warehouse at all, so its whole stock is
    // invisible to the snapshot.
    const { data } = await this.erp.listAll<ErpWarehouse>('warehouses');
    // Read once per pull, not per salesman: the answer cannot change mid-batch,
    // and a settings failure must not lock anyone out, so it defaults to false.
    const activationOn = await this.settings
      .salesmanActivationEnabled()
      .catch(() => false);
    let n = 0;
    const seen = new Set<string>();
    for (const w of data) {
      if (!w.code) continue; // only warehouses with an external code are syncable
      seen.add(String(w.id));
      let wh = await this.whs.findOne({ where: { whNumber: w.code }, withDeleted: true });
      if (!wh) wh = this.whs.create({ whNumber: w.code });
      wh.deletedAt = null; // restore if it had been pruned
      wh.whName = w.name ?? w.code;
      wh.isVan = w.isVan ?? false; // store type mirrors the ERP warehouse
      wh.isMain = w.isMain ?? false; // main-store flag → the ORDER flow's depot
      await this.whs.save(wh);
      await this.upsertIdMap('warehouse', w.id, w.code, w.code);

      // A van warehouse is a salesman — provision rep + login if none exists.
      // Include soft-deleted reps: the unique code index ignores deleted_at, and
      // an admin who deleted a salesman shouldn't have them auto-resurrected.
      if (w.isVan) {
        const existing = await this.reps.findOne({
          where: { code: w.code },
          withDeleted: true,
        });
        if (!existing) {
          await this.dataSource.transaction((em) =>
            // Licensing: a salesman arriving FROM the ERP is frozen on the same
            // terms as one created in the dashboard, or the lock would be
            // trivially bypassed by adding the salesman in the ERP instead.
            provisionRep(em, {
              code: w.code!,
              nameAr: w.name ?? w.code!,
              frozen: activationOn,
            }),
          );
        } else {
          await this.renameRepFromErp(existing, w.name ?? w.code!);
        }
      }
      n += 1;
    }
    // Depots deleted in the ERP → soft-delete locally. VAN warehouses are exempt:
    // a van store is a salesman, tied to a rep and their stock, and a sync must not
    // decommission one because the ERP list momentarily dropped it. Guarded against
    // an empty pull.
    await this.pruneVanished('warehouse', seen, async (code) => {
      const wh = await this.whs.findOne({ where: { whNumber: code } });
      if (wh && !wh.isVan) await this.whs.softDelete({ whNumber: code });
    });
    return n;
  }

  /**
   * Keep a salesman's name in step with their van warehouse in the ERP.
   *
   * The rep's name was written once, at provision, and never again — so renaming
   * a salesman in the ERP renamed their store here and left the salesman
   * themselves on the old name, everywhere they are shown: the mobile app's
   * header, the settlement notifications, the dashboard list, and the repName on
   * every voucher pushed back to the ERP.
   *
   * There is no local edit to lose. `RepsService.update` already strips nameAr
   * and nameEn while ERP mode is on, on the grounds that the salesman's identity
   * is ERP-managed — this is the half of that arrangement that was missing.
   *
   * The login user is renamed only when it was auto-provisioned from this same
   * salesman code. A user linked by hand is a person with their own name and an
   * account of their own; a warehouse being renamed is no reason to rename them.
   *
   * nameEn is left alone: the ERP carries one name per warehouse, so there is
   * nothing to put in it, and blanking a curated English name would be a loss.
   */
  private async renameRepFromErp(rep: Rep, erpName: string): Promise<void> {
    if (rep.nameAr === erpName) return;
    rep.nameAr = erpName;
    await this.reps.save(rep);

    if (!rep.userId || !rep.code) return;
    const users = this.dataSource.getRepository(User);
    const user = await users.findOne({ where: { id: rep.userId } });
    if (!user || user.userNumber !== rep.code) return;
    user.name = erpName;
    user.nameAr = erpName;
    await users.save(user);
  }

  /**
   * Reconcile the local customer list against the ERP's.
   *
   * WHY THIS IS NOT THE SYNC'S JOB
   * `pruneVanished` cannot do it, for two reasons that are both deliberate.
   * It only ever considers customers that are IN THE ID MAP, so a customer that
   * never came from the ERP is invisible to it; and it refuses outright when half
   * or more of the mapped set would go, because a broken page returning 5 rows of
   * 500 looks exactly like 495 deletions. Both guards are right for something
   * that runs unattended every five minutes. Neither can be relaxed to let a
   * genuine bulk cleanup through, which is why that cleanup is asked for by hand,
   * here, and reports before it touches anything.
   *
   * REPORT BY DEFAULT. `apply` has to be passed explicitly, and even then a
   * customer carrying vouchers or collections is left alone unless
   * `includeWithHistory` is also set — an archived customer keeps their documents
   * readable, but a salesman looking for a shop that has bought from them and
   * finding nothing is a support call, not a tidy database.
   */
  async reconcileCustomers(opts: {
    apply?: boolean;
    includeWithHistory?: boolean;
  } = {}): Promise<{
    erpCustomers: number;
    localCustomers: number;
    matched: number;
    onlyInErp: number;
    onlyLocally: number;
    onlyLocallyWithHistory: number;
    archived: number;
    applied: boolean;
    sampleOnlyLocally: string[];
    sampleOnlyInErp: string[];
  }> {
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled || !cfg.baseUrl || !cfg.apiKey) {
      throw new Error('ERP mode is off, so there is nothing to reconcile against');
    }

    // The ERP's whole customer list. Ordering upstream is stable now, so an
    // OFFSET walk no longer skips rows — which is what made this list wrong
    // before and is exactly what must not be wrong when deleting from it.
    const erp: ErpCustomer[] = [];
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    while (erp.length < total) {
      const { data, total: t } = await this.erp.list<ErpCustomer>('customers', {
        page,
        pageSize: 200,
      });
      total = t;
      if (data.length === 0) break;
      erp.push(...data);
      page += 1;
      if (page > 500) break;
    }
    if (erp.length === 0) {
      throw new Error('The ERP returned no customers at all; refusing to reconcile against an empty list');
    }

    const erpIds = new Set(erp.map((c) => String(c.id)));
    const erpCodes = new Set(erp.filter((c) => c.code).map((c) => String(c.code)));

    const locals = await this.customers.find();
    const maps = await this.idmap.find({ where: { entity: 'customer' } });
    const erpIdByLocal = new Map(maps.map((m) => [m.localId, m.erpId]));

    const onlyLocally: typeof locals = [];
    let matched = 0;
    for (const c of locals) {
      const mappedErpId = erpIdByLocal.get(c.customerNumber);
      // Matched on the ERP id when we have one, else on the customer number,
      // which IS the ERP code for anything that came from there.
      const isInErp = mappedErpId
        ? erpIds.has(mappedErpId)
        : erpCodes.has(c.customerNumber);
      if (isInErp) matched += 1;
      else onlyLocally.push(c);
    }

    // Which of the strangers have traded? Two queries, not two per customer.
    const withHistory = new Set<string>();
    if (onlyLocally.length) {
      const numbers = onlyLocally.map((c) => c.customerNumber);
      const ids = onlyLocally.map((c) => c.id);
      for (const chunk of chunked(numbers, 500)) {
        const rows = await this.headers.find({
          where: { customerNumber: In(chunk) },
          select: { customerNumber: true },
        });
        for (const r of rows) if (r.customerNumber) withHistory.add(r.customerNumber);
      }
      for (const chunk of chunked(ids, 500)) {
        const rows = await this.collections.find({
          where: { customerId: In(chunk) },
          select: { customerId: true },
        });
        const byId = new Map(onlyLocally.map((c) => [c.id, c.customerNumber]));
        for (const r of rows) {
          const num = byId.get(r.customerId);
          if (num) withHistory.add(num);
        }
      }
    }
    const onlyLocallyWithHistory = onlyLocally.filter((c) =>
      withHistory.has(c.customerNumber),
    ).length;

    let archived = 0;
    if (opts.apply) {
      for (const c of onlyLocally) {
        if (!opts.includeWithHistory && withHistory.has(c.customerNumber)) continue;
        await this.customers.softDelete({ id: c.id });
        archived += 1;
      }
      this.logger.warn(
        `reconcile customers: archived ${archived} local customer(s) the ERP does not have`,
      );
    }

    const localCodes = new Set(locals.map((c) => c.customerNumber));
    const onlyInErp = erp.filter(
      (c) => !(c.code && localCodes.has(String(c.code))) &&
             ![...erpIdByLocal.values()].includes(String(c.id)),
    );

    return {
      erpCustomers: erp.length,
      localCustomers: locals.length,
      matched,
      onlyInErp: onlyInErp.length,
      onlyLocally: onlyLocally.length,
      onlyLocallyWithHistory,
      archived,
      applied: Boolean(opts.apply),
      sampleOnlyLocally: onlyLocally.slice(0, 20).map(
        (c) => `${c.customerNumber} · ${c.customerName ?? ''}`.trim(),
      ),
      sampleOnlyInErp: onlyInErp.slice(0, 20).map(
        (c) => `${c.code ?? c.id} · ${c.name ?? ''}`.trim(),
      ),
    };
  }

  /**
   * Pull the ERP catalog → upsert item_cart, grouping the unit-SKUs of each
   * product into ONE cash-van item.
   *
   * The ERP models every unit of a product as a separate SKU row (the same
   * product "سبرايت ٣٥٠ مل" has a حبة SKU and a طرد-of-30 SKU). cash-van models
   * an item once (in its base unit) plus `item_units` rows for the larger units.
   * So we page all SKUs, group by `productId`, pick the base unit as the item,
   * and mirror the other units into `item_units` — no change to the ERP.
   */
  private async pullItems(): Promise<EntityRunOutcome> {
    const pageSize = 100;
    let page = 1;
    let total = Number.POSITIVE_INFINITY;
    const all: ErpSku[] = [];
    while (all.length < total) {
      const { data, total: t } = await this.erp.list<ErpSku>('skus', { page, pageSize });
      total = t;
      if (data.length === 0) break;
      all.push(...data);
      page += 1;
      if (page > 200) break; // safety cap (20k SKUs)
    }
    // Group unit-SKUs by product. Fall back to the SKU code when productId is
    // absent (older ERP) so each SKU is still its own single-unit item.
    const byProduct = new Map<string, ErpSku[]>();
    for (const s of all) {
      if (!s.sku) continue;
      const key = s.productId || s.sku;
      const group = byProduct.get(key) ?? [];
      group.push(s);
      byProduct.set(key, group);
    }
    // ERP image URLs are relative (/uploads/…). Resolve them against the ERP
    // origin once so the stored item image is directly loadable by dashboard + app.
    const cfg = await this.settings.getErpConfig().catch(() => null);
    const erpOrigin = cfg?.baseUrl ? cfg.baseUrl.replace(/\/+$/, '') : null;
    // Skip-and-continue, per product.
    //
    // One product used to abort the whole catalogue: `item_cart.barcode` is
    // UNIQUE, two ERP products can carry the same barcode (or a blank one, which
    // falls back to the SKU), and the resulting
    // `duplicate key value violates unique constraint "uq_item_cart_barcode"`
    // propagated out of the loop. Every product after it in the batch was lost,
    // and because the error is deterministic the NEXT sweep died on the same row
    // — on the live install that is `item: failed, 0` on every run since the
    // clash appeared, i.e. the catalogue simply stopped updating. One unusable
    // product must cost one product.
    let processed = 0;
    let skipped = 0;
    let changed = 0;
    for (const skus of byProduct.values()) {
      try {
        if (await this.upsertProductItem(skus, erpOrigin)) changed += 1;
        processed += 1;
      } catch (err) {
        skipped += 1;
        const base = this.baseSku(skus);
        this.logger.warn(
          `Skipped ERP product ${base?.sku ?? '(no sku)'} ` +
            `(${base?.productName ?? base?.label ?? 'unnamed'}): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // Tell the vans ONLY when a product actually moved. `processed` is the whole
    // catalogue on every sweep, so signalling on that would have every van
    // re-downloading it every five minutes over mobile data — which is why this
    // counts real mutations instead.
    if (changed > 0) {
      this.logger.log(`items: ${changed}/${processed} products changed — signalling vans`);
      this.events.emit('items.changed', { reason: 'erp.items.pulled' });
    }
    // Items whose every SKU disappeared from the ERP → soft-delete locally. Keeps
    // the item on its historical vouchers (RESTRICT) while hiding it from the
    // dashboard and every van. `all` is the full SKU snapshot; the guard in
    // pruneVanished makes an empty/failed pull a no-op.
    const seenItemIds = new Set(all.map((s) => String(s.id)));
    const removed = await this.pruneVanished('item', seenItemIds, async (num) => {
      await this.items.softDelete({ itemNumber: num });
    });
    if (removed > 0) this.events.emit('items.changed', { reason: 'erp.items.pruned' });
    return { count: processed, skipped };
  }

  /** Resolve an ERP image path to an absolute URL (pass through absolute URLs). */
  private absoluteImageUrl(raw: string | null | undefined, erpOrigin: string | null): string | null {
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (!erpOrigin) return null; // can't make a relative path loadable without the origin
    return `${erpOrigin}/${raw.replace(/^\/+/, '')}`;
  }

  /** Pick the base unit (multiplier 1) from a product's unit-SKUs. */
  private baseSku(skus: ErpSku[]): ErpSku {
    return (
      skus.find((s) => s.isBaseUnit) ??
      skus.find((s) => Math.round(Number(s.unitMultiplier) || 1) === 1) ??
      skus[0]
    );
  }

  /**
   * Upsert one product (all its unit-SKUs) as a single cash-van item named by
   * the PRODUCT, plus an `item_units` row per larger unit. The base unit becomes
   * the item itself; the bigger units (طرد …) are attached with their per-item
   * piece count + barcode + sale price.
   */
  private async upsertProductItem(
    skus: ErpSku[],
    erpOrigin: string | null = null,
  ): Promise<boolean> {
    const base = this.baseSku(skus);
    const itemNumber = base?.sku;
    if (!itemNumber) return false;
    const productName = base.productName || base.label || base.sku;

    // withDeleted: an item the ERP deleted then brought back must be restored, not
    // re-inserted beside its soft-deleted self (item_number / barcode are unique).
    let item = await this.items.findOne({ where: { itemNumber }, withDeleted: true });
    const isNew = !item;
    if (!item) item = this.items.create({ itemNumber });
    // A pruned item the ERP still lists must be RESTORED. Capture the soft-deleted
    // state BEFORE clearing it and force the write below: when no other field
    // changed, itemFingerprint sees no diff, the save is skipped, and this
    // `deletedAt = null` is silently dropped — leaving the item hidden forever.
    const wasDeleted = !isNew && item.deletedAt != null;
    item.deletedAt = null; // restore if it had been pruned
    // Snapshot BEFORE the assignments, so we can tell a real change from the
    // 99% of sweeps that rewrite a product with identical values. The vans are
    // told to re-pull the catalogue off the back of this, and a signal on every
    // 5-minute sweep would have every van downloading the whole catalogue over
    // mobile data all day.
    const before = isNew ? null : this.itemFingerprint(item);
    item.sku = base.sku;
    item.name = productName; // the PRODUCT name, never the unit name
    item.nameAr = productName; // ERP is master → its product name is the Arabic name
    item.nameEn = productName;
    // cash-van's barcode is required AND unique; the ERP's is neither. Two
    // products sharing a barcode (or both blank, so both fall back to their SKU)
    // used to collide on uq_item_cart_barcode. Prefer the ERP barcode, step down
    // to the SKU — which IS unique per product — when it is already spoken for.
    item.barcode = await this.freeItemBarcode(base.barcode || base.sku, base.sku, item.id);
    item.price = Math.round((Number(base.sellingPrice) || 0) * 1000); // major → fils
    item.cost = Math.round((Number(base.unitCost) || 0) * 1000); // major → fils
    item.isActive = base.isActive ?? true;
    // The product's category, which the van app groups the catalogue by. The ERP
    // always sent it; it was never copied, so every ERP item arrived here with no
    // category and the app's category filter had nothing to list. Categories
    // sync before items, so the id-map already holds it.
    const catMap = base.categoryId
      ? await this.idmap.findOne({ where: { entity: 'category', erpId: base.categoryId } })
      : null;
    item.categoryId = catMap?.localId ?? null;
    item.erpCategoryId = base.categoryId ?? null;
    // Only overwrite the stored image when this sweep yields a usable one. A sweep
    // that returns no image, or a relative path we can't resolve (erpOrigin
    // momentarily unavailable), must NOT blank an image the item already shows —
    // an unconditional assign here made product images vanish on the next sync.
    const resolvedImage = this.absoluteImageUrl(base.imageUrl, erpOrigin);
    if (resolvedImage) item.imageUrl = resolvedImage;

    // Tobacco tax: the ERP /skus already resolves SKU→product inheritance. Map
    // the ERP profile id → our local profile id (synced just before items), and
    // store the consumer price in fils per base piece.
    item.isTobaccoProduct = base.isTobaccoProduct ?? false;
    if (item.isTobaccoProduct) {
      const localProfile = base.tobaccoTaxProfileId
        ? await this.tobaccoProfiles.findOne({ where: { erpId: base.tobaccoTaxProfileId } })
        : null;
      item.tobaccoTaxProfileId = localProfile?.id ?? null;
      item.consumerPriceFils =
        base.consumerPrice != null ? Math.round(Number(base.consumerPrice) * 1000) : null;
    } else {
      item.tobaccoTaxProfileId = null;
      item.consumerPriceFils = null;
    }

    // Returnable packaging. The link arrives as the container's BASE sku and is
    // resolved to a local item_number through erp_id_map — the same resolution
    // every other sku reference goes through — because a voucher line can only
    // name an item that way.
    //
    // An UNRESOLVED link is stored as null rather than guessed at. The container
    // item may simply not have been synced yet (catalogue order is not
    // guaranteed), and the next sync pass fixes it; inventing an item_number
    // would attach every bucket to the wrong item until someone noticed.
    item.isReturnableContainer = base.isReturnableContainer ?? false;
    if (item.isReturnableContainer) {
      // A container does not itself ship in a container — the DB CHECK enforces
      // it, and the ERP refuses to save such a product in the first place.
      item.containerItemNumber = null;
      item.containersPerBaseUnit = 1;
    } else if (base.containerSkuId || base.containerSkuCode) {
      const mapped = base.containerSkuId
        ? await this.idmap.findOne({
            where: { entity: 'item', erpId: String(base.containerSkuId) },
          })
        : null;
      const resolved =
        mapped?.localId ??
        (base.containerSkuCode
          ? (await this.items.findOne({ where: { itemNumber: base.containerSkuCode } }))
              ?.itemNumber ?? null
          : null);
      item.containerItemNumber = resolved;
      const per = Number(base.containersPerBaseUnit ?? 1);
      item.containersPerBaseUnit = Number.isFinite(per) && per > 0 ? Math.round(per) : 1;
      if (!resolved) {
        this.logger.debug(
          `item ${itemNumber}: container sku ${base.containerSkuId ?? base.containerSkuCode} ` +
            'not resolved yet — will link on a later pass',
        );
      }
    } else {
      item.containerItemNumber = null;
      item.containersPerBaseUnit = 1;
    }

    const itemChanged = isNew || wasDeleted || before !== this.itemFingerprint(item);
    // Skipping the write when nothing moved is not just about the signal: it
    // spares the database a full-catalogue UPDATE storm every five minutes.
    if (itemChanged) item = await this.items.save(item);
    let changed = itemChanged;

    // Map every unit-SKU (base + larger) to this item, so movements/sales that
    // reference any unit's SKU resolve back to the same cash-van item.
    for (const s of skus) {
      await this.upsertIdMap('item', String(s.id), s.sku, itemNumber);
    }

    // Mirror EVERY non-base unit into item_units — larger packs (طرد, multiplier
    // 24) and same-size units alike.
    //
    // Same-size units used to be dropped on the assumption that multiplier 1
    // means "identical to the base, nothing to convert". That is true of the
    // arithmetic and false of the business: a unit is also how the ERP models a
    // VARIANT — a colour, a flavour, a scent — all of which are the same size
    // and all of which a salesman has to be able to pick in the field. Skipping
    // them meant six colours collapsed into one item and the rep sold an
    // arbitrary one.
    for (const s of skus) {
      if (s === base) continue;
      const mult = Math.max(1, Math.round(Number(s.unitMultiplier) || 1));
      const unitName = (s.unitLabel || s.label || '').trim();
      if (!unitName) continue; // unnamed units have nothing to show or match on
      // A larger-unit SKU that previously came through as its own item_cart row
      // (before grouping) is now an item_unit — drop the stale item if present.
      if (s.sku !== itemNumber) {
        await this.items.delete({ itemNumber: s.sku }).catch(() => undefined);
      }
      const unit = await this.ensureUnit(unitName, mult);
      let iu = await this.itemUnits.findOne({
        where: { itemId: item.id, unitId: unit.id },
      });
      const unitIsNew = !iu;
      if (!iu) iu = this.itemUnits.create({ itemId: item.id, unitId: unit.id });
      const unitBefore = unitIsNew ? null : this.unitFingerprint(iu);
      // Same uniqueness story as the item barcode above (uq_item_units_barcode).
      iu.barcode = await this.freeUnitBarcode(s.barcode || s.sku, s.sku, iu.id);
      iu.qty = mult;
      iu.salePrice = (Number(s.sellingPrice) || 0).toFixed(3); // JOD major, to the fil
      // Both of these are written on UPDATE as well as INSERT, and that is what
      // migrates an install that already ran: its colour units exist, so this
      // loop finds them and an insert-only write would never touch them again.
      // They carry no SKU and `is_stock_unit = false` (the migration's
      // behaviour-preserving default), i.e. they still all share the item's base
      // pool. Re-writing on every sync is what flips those 66 rows onto their
      // own pools — no backfill script, no manual step, just the next sync.
      iu.erpSkuCode = s.sku;
      // A same-size sibling SKU is how the ERP spells a VARIANT — a colour, a
      // flavour, a scent: a different good with its own stock. A pack (mult > 1)
      // is a way to ENTER a quantity of the same goods and keeps drawing from
      // the item's base pool, so it stays a packaging unit. Flipping a client's
      // كرتونة ×12 to its own pool would zero it on upgrade and fail their next
      // sale (spec §2.3).
      iu.isStockUnit = mult === 1;
      if (unitIsNew || unitBefore !== this.unitFingerprint(iu)) {
        await this.itemUnits.save(iu);
        changed = true;
      }
    }

    // A unit row still carrying the BASE SKU — left from a sync when the product
    // had a different base — claims the item's own stock for a separate pool.
    // The loop above never visits it (it skips the base), so nothing corrected
    // it. It becomes a plain ×1 unit of the base pool: the pool it filled is
    // then corrected to zero by "Match ERP", which moves that stock into the
    // base pool where the item's own unit reads it.
    const claimingBase = await this.itemUnits.find({
      where: { itemId: item.id, erpSkuCode: base.sku },
    });
    for (const iu of claimingBase) {
      iu.erpSkuCode = null;
      iu.isStockUnit = false;
      await this.itemUnits.save(iu);
      changed = true;
    }
    return changed;
  }

  /**
   * The fields of an item the salesman app actually renders or prices on.
   *
   * Anything not in here (timestamps, internal ids) must NOT make a sweep look
   * like a change, or the "only signal on a real change" guarantee is worthless.
   */
  private itemFingerprint(i: ItemCart): string {
    return JSON.stringify([
      i.sku, i.name, i.nameAr, i.nameEn, i.barcode, i.price, i.cost,
      i.isActive, i.imageUrl, i.isTobaccoProduct, i.tobaccoTaxProfileId,
      i.consumerPriceFils, i.categoryId,
      // Required, not cosmetic: the caller skips the save when the fingerprint
      // is unchanged, so a container link left out here would be computed on
      // every sync and persisted on none of them.
      i.isReturnableContainer, i.containerItemNumber, i.containersPerBaseUnit,
    ]);
  }

  /** As `itemFingerprint`, for an item_units row. */
  private unitFingerprint(u: ItemUnit): string {
    return JSON.stringify([
      u.barcode, u.qty, u.salePrice, u.erpSkuCode, u.isStockUnit, u.unitId,
    ]);
  }

  /**
   * A barcode that will not collide on `uq_item_cart_barcode`.
   *
   * Returns `preferred` when it is free (or already this item's own), else
   * `fallback` — the SKU code, which the ERP guarantees unique per product.
   * Returns `preferred` unchanged when both are taken so the insert still fails
   * loudly and the product is reported as skipped, rather than silently
   * overwriting whichever row holds it.
   */
  private async freeItemBarcode(
    preferred: string,
    fallback: string,
    selfId: string | undefined,
  ): Promise<string> {
    for (const candidate of [preferred, fallback]) {
      if (!candidate) continue;
      const holder = await this.items.findOne({
        where: { barcode: candidate },
        select: { id: true },
      });
      if (!holder || holder.id === selfId) return candidate;
    }
    return preferred || fallback;
  }

  /** As `freeItemBarcode`, for `item_units.barcode`. */
  private async freeUnitBarcode(
    preferred: string,
    fallback: string,
    selfId: string | undefined,
  ): Promise<string> {
    for (const candidate of [preferred, fallback]) {
      if (!candidate) continue;
      const holder = await this.itemUnits.findOne({
        where: { barcode: candidate },
        select: { id: true },
      });
      if (!holder || holder.id === selfId) return candidate;
    }
    return preferred || fallback;
  }

  /** Find-or-create a unit master row keyed by its name (e.g. طرد). */
  private async ensureUnit(name: string, baseQty: number): Promise<Unit> {
    let unit = await this.units.findOne({ where: { code: name } });
    if (!unit) unit = this.units.create({ code: name });
    unit.nameAr = unit.nameAr || name;
    unit.nameEn = name;
    unit.baseQty = Math.max(1, Math.round(baseQty));
    return this.units.save(unit);
  }

  private async upsertIdMap(
    entity: string,
    erpId: string,
    erpCode: string | null,
    localId: string,
  ): Promise<void> {
    let m = await this.idmap.findOne({ where: { entity, erpId } });
    if (!m) m = this.idmap.create({ entity, erpId });
    m.erpCode = erpCode;
    m.localId = localId;
    await this.idmap.save(m);
  }

  /**
   * Reconcile the local table against the ERP: SOFT-DELETE every local row of
   * `entity` whose ERP record is gone (its id is not in `seenErpIds`, the full set
   * the just-finished pull saw). ERP is the master, so a record deleted there must
   * disappear from the dashboard and the app — soft-delete does exactly that: a
   * `@DeleteDateColumn` row is hidden from every repository read, YET it physically
   * stays, so the RESTRICT foreign keys from vouchers/collections still hold and the
   * history stays readable. Reappearance is handled by the pulls, which look the row
   * up `withDeleted` and clear `deleted_at`.
   *
   * WIPE GUARD — the reason this is a helper and not four ad-hoc loops: NEVER prune
   * from an empty snapshot. If the ERP returned nothing for this entity (an outage, a
   * bad page, an auth blip, or the ERP itself was reset), "everything vanished" is a
   * lie and pruning would erase the whole catalogue — the exact way this install lost
   * its data once. An empty pull leaves every local row untouched.
   *
   * A local row can carry SEVERAL erp ids (an item groups its unit-SKUs), so it is
   * pruned only when NONE of its ids survive — removing one variant never deletes the
   * item.
   */
  private async pruneVanished(
    entity: string,
    seenErpIds: Set<string>,
    softDeleteLocal: (localId: string) => Promise<void>,
  ): Promise<number> {
    if (seenErpIds.size === 0) {
      this.logger.warn(`prune ${entity}: skipped — empty ERP snapshot (wipe guard)`);
      return 0;
    }
    const maps = await this.idmap.find({ where: { entity } });
    const idsByLocal = new Map<string, string[]>();
    for (const m of maps) {
      const arr = idsByLocal.get(m.localId) ?? [];
      arr.push(m.erpId);
      idsByLocal.set(m.localId, arr);
    }
    const vanished = [...idsByLocal].filter(
      ([, erpIds]) => !erpIds.some((id) => seenErpIds.has(id)),
    );
    // PROPORTION GUARD. An empty snapshot is not the only bad one — a broken page
    // can return 5 of 500 rows with no error, and pruning the "missing" 495 is a
    // wipe in slow motion. Half or more of a mapped catalogue disappearing in one
    // pull is not a real day's deletions; treat it as a bad snapshot and prune
    // nothing. Genuine bulk removals are done deliberately from the ERP a chunk at
    // a time, or via a manual reconcile — never silently here.
    if (idsByLocal.size >= 4 && vanished.length / idsByLocal.size >= 0.5) {
      this.logger.warn(
        `prune ${entity}: skipped — ${vanished.length}/${idsByLocal.size} would be removed ` +
          `(≥50%); treating as a bad snapshot, not real deletions`,
      );
      return 0;
    }
    let pruned = 0;
    for (const [localId] of vanished) {
      try {
        await softDeleteLocal(localId);
        pruned += 1;
      } catch (e) {
        this.logger.warn(
          `prune ${entity} ${localId}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }
    if (pruned) {
      this.logger.log(`prune ${entity}: removed ${pruned} record(s) gone from the ERP`);
    }
    return pruned;
  }

  private async saveCursor(
    entity: string,
    status: string,
    count: number,
    error: string | null,
    extra: { skipped?: number; durationMs?: number } = {},
  ): Promise<void> {
    let c = await this.cursors.findOne({ where: { entity } });
    if (!c) c = this.cursors.create({ entity });
    c.lastRunAt = new Date();
    c.lastStatus = status;
    c.lastCount = count;
    c.lastError = error;
    c.lastSkipped = extra.skipped ?? 0;
    if (extra.durationMs !== undefined) c.durationMs = extra.durationMs;
    await this.cursors.save(c);
  }
}
