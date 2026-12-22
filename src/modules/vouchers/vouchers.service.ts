import { asksForCash, classifyReturnPayment, returnPaymentMilli } from './returns/return-payment';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager, In, Repository } from 'typeorm';

import { VoucherHeader } from './entities/voucher-header.entity';
import { VoucherTransaction } from './entities/voucher-transaction.entity';
import { Payment } from './entities/payment.entity';
import { PaymentCheque } from './entities/payment-cheque.entity';
import { TransactionKind } from './entities/transaction-kind.entity';
import { Customer } from '../customers/entities/customer.entity';
import { ItemCart } from '../items/entities/item-cart.entity';
import { itemTaxPercent } from '../items/item-tax-rate';
import { ItemUnit } from '../units/entities/item-unit.entity';
import { TobaccoTaxProfile } from '../items/entities/tobacco-tax-profile.entity';
import { User } from '../users/entities/user.entity';
import { Rep } from '../reps/entities/rep.entity';

import {
  CreateVoucherDto,
  VoucherLineDto,
} from './dto/create-voucher.dto';
import { ListVouchersQueryDto } from './dto/list-vouchers-query.dto';
import { UserContextService } from '../../common/context/user-context.service';
import { CustomerProximityService } from '../customers/customer-proximity.service';
import { CustomersService } from '../customers/customers.service';
import { OffersService } from '../offers/offers.service';
import { OffersEngineService } from '../offers/offers-engine.service';
import { SettingsService } from '../settings/settings.service';
import { calcVoucher, toFils, filsToJod, type TaxMode } from './voucher-calc';
import { calculateTobaccoTax, type TobaccoTaxProfileData } from './tobacco-tax-calc';
import type { EvaluationResult } from '../offers/offers.types';
import { paymentTypeOf } from '../offers/offers.types';

/** Resolved tobacco context for one voucher line (null = not a tobacco line). */
interface TobaccoLineCtx {
  profile: TobaccoTaxProfileData;
  /** Consumer price per BASE piece, integer fils. */
  consumerPerPieceFils: number;
}

/** Map a stored tobacco profile row to the pure engine's profile shape. */
function toEngineProfile(p: TobaccoTaxProfile): TobaccoTaxProfileData {
  return {
    id: p.id,
    taxBase: p.taxBase,
    salesTaxEnabled: p.salesTaxEnabled,
    salesTaxRate: p.salesTaxRate,
    taxIncludedInConsumerPrice: p.taxIncludedInConsumerPrice,
    specialTaxEnabled: p.specialTaxEnabled,
    specialTaxCalculationType: p.specialTaxCalculationType,
    specialTaxBase: p.specialTaxBase,
    specialTaxRate: p.specialTaxRate ?? null,
    specialTaxFixedAmount: p.specialTaxFixedAmount ?? null,
    withheldTaxEnabled: p.withheldTaxEnabled,
    withheldTaxCalculationType: p.withheldTaxCalculationType,
    withheldTaxBase: p.withheldTaxBase,
    withheldTaxAmount: p.withheldTaxAmount ?? null,
    withheldTaxRate: p.withheldTaxRate ?? null,
  };
}

/**
 * How each voucher kind moves the salesman's van stock when posted:
 *   in      → quantity += qty   (TRANSFER_IN, RETURN)
 *   out     → quantity -= qty   (SALE, TRANSFER_OUT)
 *   reserve → reserved += qty   (ORDER — committed; shipped on fulfilment)
 * Anything else (PURCHASE, PAYMENT_*, ADJUSTMENT) does not touch the van.
 */
const VAN_EFFECT: Record<string, 'in' | 'out' | 'reserve'> = {
  SALE: 'out',
  TRANSFER_OUT: 'out',
  RETURN: 'in',
  RETURN_IN: 'in',
  TRANSFER_IN: 'in',
  ORDER: 'reserve',
  // Empties are real stock the rep is physically carrying: three buckets taken
  // back ride in the van until they are unloaded at the warehouse like anything
  // else. They move no money — see enforceContainerLines.
  CONTAINER_IN: 'in',
  CONTAINER_OUT: 'out',
};

/**
 * Header trans_kind for a stock-to-stock transfer. Each of its lines moves qty
 * out of `fromStoreNumber` and into `toStoreNumber` in a single voucher — no
 * separate IN voucher needed.
 */
const TRANSFER_KIND = 'TRANSFER';

/**
 * Voucher kinds that mean a rep physically called on a customer. A transfer or
 * an adjustment moves stock in a warehouse and is not a visit.
 */
const VISIT_KINDS = new Set(['SALE', 'RETURN', 'ORDER']);

/** Voucher-number prefix per kind (SALE → INV …). Fallback: first 3 letters. */
const VOUCHER_PREFIX: Record<string, string> = {
  SALE: 'INV',
  RETURN: 'RET',
  ORDER: 'ORD',
  VENDOR_RETURN: 'VRT',
  PURCHASE: 'PUR',
  IN: 'IN',
  OUT: 'OUT',
  TRANSFER: 'TRF',
  TRANSFER_IN: 'TIN',
  TRANSFER_OUT: 'TOUT',
  ADJUSTMENT: 'ADJ',
  PAYMENT_IN: 'RCV',
  PAYMENT_OUT: 'PAY',
  CONTAINER_IN: 'CIN',
  CONTAINER_OUT: 'COUT',
};
import { CreateChequeDto } from './dto/create-cheque.dto';
import {
  enqueueOutboxWithin,
  outboxKindForVoucher,
} from '../erp-sync/outbox-enqueue';
import { mayGoNegative } from '../warehouses/negative-stock';
import { returnLineStore } from './return-source';


/** Permission keys gating sensitive salesman actions (F10). */
export const PERM_RETURN_DIRECT = 'vouchers.return.direct';
/** May create returns at all (off → no returns). */
export const PERM_RETURN_CREATE = 'vouchers.return.create';
/** When set (with create), each return needs admin approval before it posts. */
export const PERM_RETURN_APPROVAL = 'vouchers.return.approval';
export const PERM_PRICE_OVERRIDE = 'vouchers.priceOverride';
/**
 * May move returnable containers (CONTAINER_IN / CONTAINER_OUT).
 *
 * Separate from the return keys on purpose. Collecting empties is routine, has
 * no money in it, and should need no approval — while a goods return stays
 * gated exactly as it was. Safe to grant widely only because a container
 * document may name nothing but flagged container items, at zero price.
 */
export const PERM_CONTAINER_MOVE = 'vouchers.container.move';
/**
 * The salesman may ASK a supervisor to put free items on a voucher.
 *
 * OPT-IN, unlike the capability keys. SYSTEM-OVERVIEW §4.4 records two deliberate
 * defaults: capabilities that always existed are opt-out, so an older server cannot
 * hide a tile a rep needs; `requireLocation` is a requirement, so a missing key is
 * false and an out-of-date server can never lock a rep out. This is the second kind.
 * It gives stock away, and a server that has not heard of it must not hand a rep
 * that power by omission.
 */
export const PERM_FREE_ITEM_REQUEST = 'vouchers.freeItem.request';
/** Optional ceiling on a single request, e.g. `vouchers.freeItem.max:5`. */
export const PERM_FREE_ITEM_MAX_PREFIX = 'vouchers.freeItem.max:';
// The discount keys moved to common/constants/permissions.ts when discounts were
// ungated — re-exported so existing importers keep working.
export {
  PERM_DISCOUNT_DIRECT,
  PERM_DISCOUNT_APPROVAL,
  PERM_DISCOUNT_MAX_PREFIX,
} from '../../common/constants/permissions';

/**
 * Canonical transaction kinds the app relies on. Ensured on every startup so a
 * fresh/clean DB can always create SALE/RETURN/ORDER/… vouchers (and mirror them
 * to the ERP) — no manual seed needed. Insert-only (never clobbers a curated row).
 */
const STANDARD_TRANS_KINDS: ReadonlyArray<{
  transKind: string;
  transName: string;
  sign: number;
}> = [
  { transKind: 'SALE', transName: 'بيع', sign: -1 },
  { transKind: 'RETURN', transName: 'مرتجع', sign: 1 },
  { transKind: 'ORDER', transName: 'طلبية', sign: 0 },
  { transKind: 'TRANSFER_IN', transName: 'تحميل المركبة', sign: 1 },
  { transKind: 'TRANSFER_OUT', transName: 'تنزيل المركبة', sign: -1 },
  { transKind: 'TRANSFER', transName: 'تحويل بين المخازن', sign: 0 },
  { transKind: 'IN', transName: 'إدخال للمخزن', sign: 1 },
  { transKind: 'OUT', transName: 'إخراج من المخزن', sign: -1 },
  { transKind: 'PURCHASE', transName: 'شراء', sign: 1 },
  { transKind: 'VENDOR_RETURN', transName: 'مرتجع مورد', sign: -1 },
  { transKind: 'ADJUSTMENT', transName: 'تسوية', sign: 0 },
  { transKind: 'PAYMENT_IN', transName: 'سند قبض', sign: 0 },
  { transKind: 'PAYMENT_OUT', transName: 'سند صرف', sign: 0 },
  // Returnable packaging. Signed like a return and a sale respectively, because
  // that is how they move stock; they carry no value, so they reach no ledger.
  { transKind: 'CONTAINER_IN', transName: 'استلام فوارغ', sign: 1 },
  { transKind: 'CONTAINER_OUT', transName: 'تسليم فوارغ', sign: -1 },
];

/** The two zero-value packaging documents. Neither is a sale, a return, or a visit. */
export const CONTAINER_KINDS: ReadonlySet<string> = new Set([
  'CONTAINER_IN',
  'CONTAINER_OUT',
]);

/**
 * The rep's position at save time, as a pair or not at all.
 *
 * A lat with no lng is not a location — storing one half would put a
 * confident-looking marker on the equator or the meridian. Coordinate RANGES are
 * already enforced by CreateVoucherDto; this only decides pair-or-nothing.
 */
export function saleLocationOf(dto: {
  repLat?: number | null;
  repLng?: number | null;
}): { saleLat: number | null; saleLng: number | null } {
  const lat = Number(dto.repLat);
  const lng = Number(dto.repLng);
  const ok =
    dto.repLat != null &&
    dto.repLng != null &&
    Number.isFinite(lat) &&
    Number.isFinite(lng);
  return ok ? { saleLat: lat, saleLng: lng } : { saleLat: null, saleLng: null };
}

/**
 * Field separator for the stock-pool composite key.
 *
 * ASCII Unit Separator (0x1F), and specifically NOT NUL (0x00).
 *
 * The key identifies a pool by (store, itemNumber, stockUnitCode), and one of its
 * uses is the advisory-lock call below, where it travels to Postgres as a bind
 * parameter. Postgres `text` cannot represent a NUL byte, so a key built with one
 * is rejected outright:
 *
 *   invalid byte sequence for encoding "UTF8": 0x00
 *
 * That killed EVERY voucher drawing on a van store — the lock is taken before the
 * stock check, so the whole POST failed and the handset's offline sale sat in its
 * outbox retrying forever with nothing the rep could see.
 *
 * 0x1F carries the same guarantee that made NUL attractive — no store number, item
 * number or unit code can contain it, so the parts cannot run together and alias
 * two different pools onto one key — while being ordinary text on the wire.
 */
export const POOL_KEY_SEP = '\u001f';

/**
 * A stock pool's identity: one store, one item, one unit pool.
 *
 * Built in one place because it is used twice — the in-memory aggregation map and
 * the advisory-lock key — and the two must name the same pool. They were separate
 * template literals, which is how one of them kept a NUL after the other's use
 * changed (see [POOL_KEY_SEP]). Note the two call sites pass the fields in
 * different orders; that is harmless as long as each is internally consistent,
 * and it is why this takes named parts rather than a spread.
 */
export function poolKey(...parts: Array<string | null | undefined>): string {
  return parts.map((p) => p ?? '').join(POOL_KEY_SEP);
}

@Injectable()
export class VouchersService implements OnModuleInit {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(VoucherHeader)
    private readonly headersRepo: Repository<VoucherHeader>,
    @InjectRepository(PaymentCheque)
    private readonly chequesRepo: Repository<PaymentCheque>,
    private readonly userCtx: UserContextService,
    private readonly proximity: CustomerProximityService,
    private readonly customersService: CustomersService,
    private readonly events: EventEmitter2,
    private readonly offers: OffersService,
    private readonly offersEngine: OffersEngineService,
    private readonly settings: SettingsService,
  ) {}

  private readonly logger = new Logger(VouchersService.name);

  /**
   * Ensure the standard transaction kinds always exist (insert-only, idempotent).
   * Without this a clean DB throws "Unknown trans_kind: SALE" on the first sale.
   */
  async onModuleInit(): Promise<void> {
    try {
      const res = await this.dataSource
        .getRepository(TransactionKind)
        .createQueryBuilder()
        .insert()
        .values([...STANDARD_TRANS_KINDS])
        .orIgnore() // ON CONFLICT DO NOTHING — never overwrites a curated row
        .execute();
      const added = res.identifiers.filter(Boolean).length;
      if (added) this.logger.log(`Seeded ${added} missing transaction kind(s)`);
    } catch (e) {
      this.logger.warn(
        `Could not ensure transaction kinds: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /**
   * A SALE or ORDER bound for the ERP must name a customer.
   *
   * The ERP's `invoices.customer_id` is NOT NULL and its sales-orders endpoint
   * rejects a body without one, so a customerless document can NEVER be
   * exported — it reserves stock, looks saved, and then dies in the outbox hours
   * later with an error only an operator reading the queue would ever see. Seven
   * invoices and one order were sitting exactly like that.
   *
   * Gated on ERP sync being ON: a site running VanFlow standalone has no such
   * constraint, and imposing one would be an invented restriction.
   */
  private async requireCustomerForErp(dto: CreateVoucherDto): Promise<void> {
    if (dto.transKind !== 'SALE' && dto.transKind !== 'ORDER') return;
    if (dto.customerNumber?.trim()) return;
    const cfg = await this.settings.getErpConfig().catch(() => null);
    if (!cfg?.enabled) return;
    throw new BadRequestException(
      dto.transKind === 'ORDER'
        ? 'اختر العميل قبل حفظ الطلبية — لا يمكن إنشاء طلبية بدون عميل.'
        : 'اختر العميل قبل حفظ الفاتورة — لا يمكن ترحيلها إلى ERP بدون عميل.',
    );
  }

  /**
   * @param opts.allowOverCreditLimit only for an approved CREDIT_OVER_LIMIT
   *   request: a supervisor has agreed to this sale going past the limit. A credit
   *   hold still blocks — the hold is a stop on all credit, not a ceiling.
   * @param opts.completedOffline a sale the handset already completed offline
   *   (sync intake). Not refused for a Visa permission removed since — the sync
   *   service tells the managers instead.
   * @param opts.fromStore an order the customer placed in the store app
   *   (docs/SPEC-store-app.md). It keeps the store's prices and discounts —
   *   VanFlow's offers are not applied a second time — and it is not a visit:
   *   nobody called on the customer.
   * @param opts.storeOffers with fromStore: the manager chose VanFlow's offers
   *   for store orders too ('vanflow' or 'both', docs/SPEC-store-app.md §8),
   *   so they ARE applied, on top of whatever discount the lines carry.
   */
  async create(
    dto: CreateVoucherDto,
    opts: { allowOverCreditLimit?: boolean; completedOffline?: boolean; fromStore?: boolean; storeOffers?: boolean } = {},
  ): Promise<VoucherHeader> {
    // First, before anything reads the payments: a return is the customer's
    // credit, unless a salesman allowed to refund cash chose cash. See
    // returns/return-payment and docs/SPEC-cash-returns.md.
    const returnMethod = classifyReturnPayment(dto, asksForCash(dto) && (await this.mayReturnCash(dto)));
    if (returnMethod === 'CASH' && !opts.completedOffline) {
      // Online the salesman can still switch to credit, so an over-the-sale
      // cash refund is refused. Offline the cash has already been handed over:
      // it posts, and the sync service tells the managers.
      const over = await this.cashReturnOverSale(dto);
      if (over) {
        throw new BadRequestException({
          code: 'CASH_RETURN_OVER_SALE',
          message: `A cash return may not exceed what is left of sale ${over.saleNumber} (${over.remaining.toFixed(3)}).`,
          remaining: over.remaining.toFixed(3),
        });
      }
    }
    await this.requireCustomerForErp(dto);
    // An order converted to a sale in the office belongs to the order's rep.
    await this.ownConvertedOrderSale(dto);
    // F10 gate: salesmen need explicit permission for returns, discounts and
    // price overrides — otherwise the client must file an approval request
    // (the approving manager re-runs create() under their own role). Runs BEFORE
    // offers so system-granted offer discounts bypass the manual-discount gate.
    await this.enforceSalesmanPolicy(dto);
    if (!opts.completedOffline) await this.enforceCardPermission(dto);
    // Location lock: a rep flagged customers.requireProximity may only act on a
    // customer while within the geofence of its saved location (and seeds a
    // missing one from repLat/repLng). No-op for everyone else. Runs before any
    // stock/offer work so an out-of-range action never mutates anything.
    await this.proximity.enforce({
      customerNumber: dto.customerNumber,
      repLat: dto.repLat,
      repLng: dto.repLng,
    });
    // AR credit-limit guard: a credit (on-account) SALE may not push the customer's
    // balance over their limit. Hard block — the remedy is a manager raising the limit
    // (which mirrors down), then the rep re-creates the voucher. See
    // docs/SPEC-accounts-receivable.md.
    await this.enforceCreditLimit(dto, opts.allowOverCreditLimit === true);
    // Server-authoritative offers: bake per-line discounts and gift free-lines
    // into the dto BEFORE the voucher is built, so gifts post as real lines and
    // their stock moves. MUST run before createUnchecked (was previously dead
    // code after an early return, so offers never applied on posted sales).
    const offerResult =
      (opts.fromStore && !opts.storeOffers) || (await this.storeOrderSaleSkipsOffers(dto))
        ? null
        : await this.applyOffers(dto);
    const saleLoc = saleLocationOf(dto);
    const result = await this.createUnchecked(dto);
    // Deliberately left OUTSIDE the transaction, both of them, and both already
    // guarded: an offers bug or a visit-log hiccup must not roll back a sale.
    // That is the existing "offers never block a sale" decision, kept on
    // purpose rather than overlooked — unlike the AR debt above, which is money
    // the customer owes and now commits with the voucher.
    await this.recordOfferRedemptions(result, offerResult);
    // Every sale is also a CALL on that customer, so the dashboard and the visit
    // reports show it. Without this a full selling day reads as zero visits —
    // customer_visits was only ever written by the app's explicit "log visit".
    if (!opts.fromStore) await this.recordSaleVisit(dto, saleLoc);
    // Mirror posted vouchers to the ERP (ErpSync listener filters by kind + enqueues
    // an outbox push; no-op when ERP off). Stock IN/OUT adjustments aren't mirrored.
    if (result.isPosted) {
      this.events.emit('erp.voucher.posted', {
        voucherNumber: result.voucherNumber,
        transKind: result.transKind,
      });
    }
    return result;
  }

  /**
   * AR credit-limit enforcement for credit (on-account) SALEs. The credit amount is the
   * sum of CREDIT payment lines (JOD major). Blocks (409) when the customer is on credit
   * hold, or when a POSITIVE limit would be exceeded by balance + credit amount. A limit
   * of 0 means "not enforced" (legacy default) — use credit hold to stop a customer
   * entirely. Cash/cheque/transfer/card sales never touch AR. See
   * docs/SPEC-accounts-receivable.md.
   */
  private async enforceCreditLimit(
    dto: CreateVoucherDto,
    allowOverLimit = false,
  ): Promise<void> {
    if (dto.transKind !== 'SALE' || !dto.customerNumber) return;
    const creditAmount = (dto.payments ?? [])
      .filter((p) => p.paymentType === 'CREDIT')
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    if (creditAmount <= 0) return;

    const customer = await this.dataSource.getRepository(Customer).findOne({
      where: { customerNumber: dto.customerNumber },
    });
    if (!customer) return; // unknown customer — let the normal flow surface it

    if (customer.creditHold) {
      throw new ConflictException({
        code: 'CREDIT_HOLD',
        message: `Customer ${customer.customerName} is on credit hold — no credit sales allowed.`,
      });
    }
    if (allowOverLimit) return; // a supervisor approved this sale over the limit
    const creditLimit = Number(customer.creditLimit) || 0;
    if (creditLimit <= 0) return; // not enforced
    const balance = Number(customer.totalDebt) || 0;
    if (balance + creditAmount > creditLimit + 1e-9) {
      throw new ConflictException({
        code: 'CREDIT_LIMIT_EXCEEDED',
        message: `Credit limit exceeded for ${customer.customerName}: balance ${balance.toFixed(2)} + sale ${creditAmount.toFixed(2)} > limit ${creditLimit.toFixed(2)}.`,
        balance,
        creditLimit,
        available: creditLimit - balance,
        saleTotal: creditAmount,
      });
    }
  }

  /**
   * Immediately apply a credit voucher to the customer's outstanding debt (`total_debt`)
   * so the customer detail reflects it right away, without waiting for the next ERP
   * balance sync. A credit SALE increases the debt by the CREDIT payment amount; a credit
   * RETURN (credit note) decreases it. Cash/cheque/transfer sales don't touch the debt.
   * Best-effort — a failure here must never fail the voucher. The ERP mirror
   * (erp-sync `pullCustomerBalances`) later reconciles `total_debt` to the ERP balance.
   */
  private async applyCreditVoucherToDebt(
    em: EntityManager,
    dto: CreateVoucherDto,
  ): Promise<void> {
    if (!dto.customerNumber) return;
    if (dto.transKind !== 'SALE' && dto.transKind !== 'RETURN') return;
    const creditAmount = (dto.payments ?? [])
      .filter((p) => p.paymentType === 'CREDIT')
      .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    if (creditAmount <= 0) return;

    const signed = (dto.transKind === 'RETURN' ? -1 : 1) * creditAmount;

    // One statement, inside the voucher's transaction. Two things changed here
    // and both were costing money quietly:
    //
    // 1. It was a read-modify-write on `total_debt` with no lock. Two credit
    //    sales to one customer at once both read the old balance and one
    //    overwrote the other — the same lost-update shape as the van stock,
    //    except the number that goes missing is what the customer owes.
    //
    // 2. It ran AFTER the voucher committed, and swallowed its own failure into
    //    a log line. So a credit sale could post with the debt never applied,
    //    and the only symptom was a customer whose balance was quietly short
    //    until the next ERP balance pull happened to correct it.
    //
    // Allowed to throw now: a credit sale whose debt cannot be recorded should
    // not exist.
    //
    // No floor at zero. A customer who paid more than they owed is IN CREDIT —
    // a negative debt, which a receipt already writes (applyCollectionToDebt does
    // not clamp either) and the handset reads as money to spend. Clamping here
    // deleted it: 100 in credit, a 30 credit sale, and the balance read 0 instead
    // of -70; a return against a customer in credit erased the credit outright.
    await em.query(
      `UPDATE customers
          SET total_debt = COALESCE(total_debt, 0) + $2::numeric
        WHERE customer_number = $1`,
      [dto.customerNumber, signed.toFixed(3)],
    );
  }

  /**
   * Server-authoritative offer application (SALE and ORDER). Re-evaluates active offers
   * against the cart and bakes the result into the dto BEFORE the voucher is
   * built: per-line discounts (added to discountValue), the invoice discount
   * (added to the header discount), and free lines (appended as 100%-discount
   * transactions, net 0). The applied offer ids are stamped on the dto so the
   * client can never under- or over-claim. Best-effort and fully guarded — any
   * failure leaves the sale exactly as the client sent it (offers never block a
   * sale). Returns the evaluation when something applied, else null.
   *
   * ORDER is included because a customer order becomes the sale: quoting a rep's
   * order at list price and then discounting it on delivery means the figure the
   * customer agreed to is not the figure they are invoiced, and the difference is
   * discovered at the door. Evaluating here makes the order state its real price.
   * The engine itself has never been kind-aware — only this gate was — so the
   * same offers, conditions and priorities apply to both.
   *
   * Money: the engine works in integer fils off each item's DB price; vouchers
   * use major-unit decimal strings — we translate fils → JOD (÷1000) so the
   * posted voucher matches exactly what /offers/evaluate previewed.
   */
  /**
   * A SALE the salesman finished in the cart from a store-app order (it
   * references the order's voucher). Its lines carry the store's prices and
   * discounts; while the manager prices store orders with the store's offers
   * only ('store'), VanFlow's offers stay off it, exactly as on the order.
   */
  private async storeOrderSaleSkipsOffers(dto: CreateVoucherDto): Promise<boolean> {
    if (dto.transKind !== 'SALE' || !dto.referenceVoucherNumber) return false;
    const rows: Array<{ mode: string | null }> = await this.dataSource.query(
      `SELECT (SELECT store_offers_mode FROM app_settings WHERE id = 1) AS mode
         FROM store_orders WHERE voucher_number = $1 LIMIT 1`,
      [dto.referenceVoucherNumber],
    );
    if (!rows.length) return false;
    return rows[0]!.mode !== 'vanflow' && rows[0]!.mode !== 'both';
  }

  /**
   * BE-3: a SALE the office converts from an ORDER is the order's rep's sale.
   *
   * The dashboard sends the signed-in user's own code, so a converted pre-order
   * was filed under the admin: it never showed in the rep's invoice report or
   * counted toward the rep's sales and targets. The rep took the order; the sale
   * is theirs. Only for an office caller (admin/manager) — a salesman's own sale
   * keeps the salesman, and a store-app order delivered by another rep stays with
   * whoever delivered it. There is no "created by" column to keep the admin in;
   * the request log still names who did it.
   */
  private async ownConvertedOrderSale(dto: CreateVoucherDto): Promise<void> {
    if (dto.transKind !== 'SALE' || !dto.referenceVoucherNumber) return;
    const role = this.userCtx.get()?.role;
    if (role !== 'admin' && role !== 'manager') return;
    const order = await this.dataSource.getRepository(VoucherHeader).findOne({
      where: { voucherNumber: dto.referenceVoucherNumber, transKind: 'ORDER' },
      select: { id: true, userCode: true },
    });
    if (order?.userCode && order.userCode !== dto.userCode) dto.userCode = order.userCode;
  }

  private async applyOffers(
    dto: CreateVoucherDto,
  ): Promise<EvaluationResult | null> {
    if (dto.transKind !== 'SALE' && dto.transKind !== 'ORDER') return null;
    if (!dto.transactions?.length) return null;
    try {
      const cart = dto.transactions.map((l) => ({
        itemNumber: l.itemNumber,
        qty: Number(l.itemQty) || 0,
      }));
      // The SELLING rep's record id (reps.id) — what an offer's "المندوبون" list
      // holds. Left out, the engine fell back to the customer's own rep, so a
      // shop served by more than one salesman got the other salesman's offers
      // and not the seller's, and never matched what the phone showed.
      const rep = dto.userCode
        ? await this.resolveRep(this.dataSource.manager, dto.userCode)
        : null;
      const result = await this.offersEngine.evaluate(cart, {
        customerNumber: dto.customerNumber ?? null,
        repId: rep?.id ?? null,
        // The sale's payment type gates every offer (offer.trigger.paymentTypes):
        // any credit line makes it CREDIT, else any card line CARD (Visa), else
        // CASH — same rule as the phone's LocalOfferEvaluator.
        paymentMethod: paymentTypeOf(
          (dto.payments ?? []).map((p) => p.paymentType),
        ),
        // Rep's gift picks for ITEM_QTY_REWARD → resolved to free lines.
        chosenFreeItems: dto.chosenFreeItems ?? null,
        at: dto.inDate ? new Date(dto.inDate) : undefined,
      });
      if (!result.appliedOffers.length) return null;

      // 1) per-line discounts (fils → JOD, added to any manual discountValue).
      for (const l of result.lines) {
        if (l.lineDiscountFils <= 0) continue;
        const target = dto.transactions.find(
          (t) => t.itemNumber === l.itemNumber,
        );
        if (!target) continue;
        const existing = Number(target.discountValue ?? 0);
        target.discountValue = (existing + l.lineDiscountFils / 1000).toFixed(3);
      }

      // 2) invoice-level discount → header discount.
      if (result.invoiceDiscountFils > 0) {
        const existing = Number(dto.totalDiscountValue ?? 0);
        dto.totalDiscountValue = (
          existing +
          result.invoiceDiscountFils / 1000
        ).toFixed(3);
      }

      // 3) free lines → appended as their own line at real price, 100% discount.
      // The engine emits one qty-1 line per gift pick; merge them by item so the
      // same gift posts as a single "× N" line (like the paid lines) instead of N
      // repeated rows.
      if (result.freeLines.length) {
        const names = await this.loadItemNames(
          result.freeLines.map((f) => f.itemNumber),
        );
        const saleStore = dto.transactions.find((t) => t.storeNumber)
          ?.storeNumber;
        const merged = new Map<
          string,
          { itemNumber: string; unitPriceFils: number; qty: number }
        >();
        for (const f of result.freeLines) {
          const m = merged.get(f.itemNumber);
          if (m) m.qty += f.qty;
          else
            merged.set(f.itemNumber, {
              itemNumber: f.itemNumber,
              unitPriceFils: f.unitPriceFils,
              qty: f.qty,
            });
        }
        // The pool a gift moves out of.
        //
        // A gift line carried no unit at all, so resolveItemUnit() returned null
        // and the stock check looked in the BASE pool ('') — while an item whose
        // sellable unit owns its own pool (isStockUnit) keeps every piece in that
        // unit's pool instead. The van then held the goods and the sale was
        // refused anyway: "Not enough stock of 442 in store 105: have 0, need 1"
        // with two pieces sitting in the "حبة" pool the whole time.
        //
        // So a gift is booked in the item's own stock unit where it has one. The
        // unit is sent as a CODE, not an id, because resolveItemUnit re-resolves
        // it against the item and would reject an id belonging to another item.
        const giftUnits = await this.stockUnitCodesFor([...merged.keys()]);
        for (const f of merged.values()) {
          const unitCode = giftUnits.get(f.itemNumber);
          dto.transactions.push({
            itemNumber: f.itemNumber,
            itemName: names.get(f.itemNumber) ?? f.itemNumber,
            itemQty: String(f.qty),
            unitPrice: (f.unitPriceFils / 1000).toFixed(3),
            discountPercentage: '100',
            discountValue: '0',
            unitBaseQty: 1,
            storeNumber: saleStore,
            ...(unitCode ? { unitCode, unitName: unitCode } : {}),
          });
        }
      }

      // 4) stamp the applied offer ids (server is authoritative).
      dto.appliedOfferIds = result.appliedOffers.map((o) => o.offerId);
      return result;
    } catch (err) {
      this.logger.warn(
        `Offer application skipped for voucher: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  private async loadItemNames(
    itemNumbers: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(itemNumbers)];
    if (!unique.length) return new Map();
    const items = await this.dataSource
      .getRepository(ItemCart)
      .find({ where: { itemNumber: In(unique) } });
    // Prefer the Arabic name so gift lines read the same as the paid lines the app
    // sends (e.g. "مياه 1.5 لتر", not the English "Water 1.5L").
    return new Map(
      items.map((i) => [i.itemNumber, i.nameAr ?? i.name ?? i.itemNumber]),
    );
  }

  /**
   * The stock-unit CODE each of these items keeps its pieces in, where it has one.
   *
   * An item whose sellable unit is flagged `isStockUnit` owns its own pool, and
   * every piece of it lives there rather than in the item's base pool. A line
   * that names no unit is booked against the base pool — correct for a packaging
   * unit that converts down, wrong for an item whose stock never sits there.
   * Items with no such unit are simply absent from the map: base pool, as before.
   */
  private async stockUnitCodesFor(
    itemNumbers: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!itemNumbers.length) return out;
    const rows: Array<{ item_number: string; code: string }> =
      await this.dataSource.query(
        `SELECT ic.item_number, u.code
           FROM item_units iu
           JOIN item_cart ic ON ic.id = iu.item_id
           JOIN units u ON u.id = iu.unit_id
          WHERE ic.item_number = ANY($1::text[])
            AND iu.is_stock_unit = true
            AND u.code IS NOT NULL AND u.code <> ''`,
        [itemNumbers],
      );
    // One stock unit per item is the shape the app builds; if a second ever
    // appears, the first by query order wins rather than the line losing its
    // pool entirely.
    for (const r of rows) if (!out.has(r.item_number)) out.set(r.item_number, r.code);
    return out;
  }

  /**
   * Best-effort redemption recording from the server's own evaluation. Runs
   * AFTER the sale committed and is fully guarded — a failure is logged and
   * swallowed so it can never roll back or block a sale.
   *
   * SALE only, even though ORDER now evaluates offers too. A redemption is what
   * the engine counts against `totalRedemptionLimit` and `perCustomerLimit`, so
   * recording one for an order would spend the offer on a document that has
   * delivered nothing — and then refuse it to the very sale that order becomes.
   * The order quotes the offer; the sale consumes it.
   */
  private async recordOfferRedemptions(
    header: VoucherHeader,
    result: EvaluationResult | null,
  ): Promise<void> {
    if (header.transKind !== 'SALE') return;
    if (!result || !result.appliedOffers.length) return;
    try {
      await this.offers.recordApplied({
        voucherNumber: header.voucherNumber,
        customerNumber: header.customerNumber ?? null,
        applied: result.appliedOffers.map((o) => ({
          offerId: o.offerId,
          discountFils: o.discountFils,
          freeItems: o.freeItems,
        })),
      });
    } catch (err) {
      this.logger.warn(
        `Offer redemption recording failed for voucher ${header.voucherNumber}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Resolve each voucher line's tobacco context (aligned 1:1 with dto.transactions).
   * Returns all-null when the feature is off / not a SALE. A tobacco item that is
   * missing its profile or consumer price fails fast (can't sell an unconfigured
   * tobacco item). Only active profiles are honored.
   */
  private async resolveTobaccoLines(
    em: EntityManager,
    dto: CreateVoucherDto,
    items: ItemCart[],
    enabled: boolean,
  ): Promise<(TobaccoLineCtx | null)[]> {
    const empty = dto.transactions.map(() => null as TobaccoLineCtx | null);
    if (!enabled) return empty;

    const itemByNumber = new Map(items.map((i) => [i.itemNumber, i]));
    const tobaccoItems = items.filter((i) => i.isTobaccoProduct);
    if (tobaccoItems.length === 0) return empty;

    const profileIds = [
      ...new Set(
        tobaccoItems
          .map((i) => i.tobaccoTaxProfileId)
          .filter((x): x is string => !!x),
      ),
    ];
    const profiles = profileIds.length
      ? await em.getRepository(TobaccoTaxProfile).find({
          where: { id: In(profileIds), isActive: true },
        })
      : [];
    const profileById = new Map(profiles.map((p) => [p.id, p]));

    return dto.transactions.map((line) => {
      const item = itemByNumber.get(line.itemNumber);
      if (!item || !item.isTobaccoProduct) return null;
      if (!item.tobaccoTaxProfileId) {
        throw new BadRequestException(
          `Tobacco item ${item.itemNumber} has no tobacco tax profile assigned`,
        );
      }
      const profileRow = profileById.get(item.tobaccoTaxProfileId);
      if (!profileRow) {
        throw new BadRequestException(
          `Tobacco item ${item.itemNumber}: tax profile is missing or inactive`,
        );
      }
      if (item.consumerPriceFils == null) {
        throw new BadRequestException(
          `Tobacco item ${item.itemNumber} has no consumer price set`,
        );
      }
      return {
        profile: toEngineProfile(profileRow),
        consumerPerPieceFils: item.consumerPriceFils,
      };
    });
  }

  private async createUnchecked(dto: CreateVoucherDto): Promise<VoucherHeader> {
    // Read OUTSIDE the transaction: this is a settings query with a decrypt on
    // it, and holding voucher locks open across it buys nothing. A flag that
    // flips between here and the commit costs at most one document taking the
    // previous answer, which the sweep picks up.
    const erpEnabled = await this.settings
      .getErpConfig()
      .then((c) => c.enabled)
      .catch(() => false);

    return this.dataSource.transaction(async (em) => {
      const tk = await this.loadTransKind(em, dto.transKind);
      const isTransferVoucher = dto.transKind === TRANSFER_KIND;

      // A RETURN must reference its original SALE voucher; its lines must be
      // items from that sale and go back into the SAME store the sale left from.
      // (Runs before number generation so the return's store is known.)
      const referenceVoucherNumber = dto.referenceVoucherNumber ?? null;
      if (dto.transKind === 'RETURN') {
        if (!referenceVoucherNumber) {
          throw new BadRequestException(
            'A RETURN must reference the original SALE voucher (referenceVoucherNumber)',
          );
        }
        const sale = await em.getRepository(VoucherHeader).findOne({
          where: { voucherNumber: referenceVoucherNumber },
          relations: { transactions: true },
        });
        if (!sale) {
          throw new NotFoundException(
            `Sale voucher ${referenceVoucherNumber} not found`,
          );
        }
        if (sale.transKind !== 'SALE') {
          throw new BadRequestException(
            `Voucher ${referenceVoucherNumber} is not a SALE`,
          );
        }
        const saleStoreByItem = new Map<string, string | null>();
        for (const t of sale.transactions ?? []) {
          saleStoreByItem.set(
            t.itemNumber,
            t.fromStoreNumber ?? t.storeNumber ?? null,
          );
        }
        for (const line of dto.transactions) {
          if (!saleStoreByItem.has(line.itemNumber)) {
            throw new BadRequestException(
              `Item ${line.itemNumber} is not on sale voucher ${referenceVoucherNumber}`,
            );
          }
          line.storeNumber =
            returnLineStore({
              saleStore: saleStoreByItem.get(line.itemNumber),
              lineStore: line.storeNumber,
              saleUserCode: sale.userCode,
              returnUserCode: dto.userCode,
            }) ?? line.storeNumber;
        }
      }

      // Auto-generate a serial voucher number when not supplied. Keyed off the
      // STORE the voucher affects: <prefix>-<storeNumber><6-digit serial>.
      if (!dto.voucherNumber || !dto.voucherNumber.trim()) {
        const sLine = dto.transactions.find(
          (l) => l.storeNumber || l.fromStoreNumber || l.toStoreNumber,
        );
        const store =
          sLine?.storeNumber ??
          sLine?.fromStoreNumber ??
          sLine?.toStoreNumber ??
          'NA';
        dto.voucherNumber = await this.nextVoucherNumber(em, dto.transKind, store);
      }
      const dup = await em.getRepository(VoucherHeader).exist({
        where: { voucherNumber: dto.voucherNumber },
      });
      if (dup) {
        throw new ConflictException(
          `Voucher ${dto.voucherNumber} already exists`,
        );
      }

      // Tax is ALWAYS taken from the item record (DB), never trusted from the
      // client — overwrite each line's taxPercentage with the item's own rate.
      const itemNumbers = [...new Set(dto.transactions.map((l) => l.itemNumber))];
      let items: ItemCart[] = [];
      if (itemNumbers.length) {
        items = await em.getRepository(ItemCart).find({
          where: { itemNumber: In(itemNumbers) },
        });
        // Read from both of the item's rate columns — see itemTaxPercent. Reading
        // only the legacy one charged every sale 0% tax, which is what made every
        // report print subTotal = netTotal: there was no tax content to strip out.
        const rateOf = (i: ItemCart): string => String(itemTaxPercent(i));
        const taxByItem = new Map(items.map((i) => [i.itemNumber, rateOf(i)]));
        for (const line of dto.transactions) {
          const tax = taxByItem.get(line.itemNumber);
          if (tax !== undefined) line.taxPercentage = tax;
        }
      }

      // A container document may name NOTHING but flagged containers, at zero
      // price. This check — not an approval step — is what makes
      // `can_handle_containers` safe to grant to every dairy rep: without it the
      // flag would be a way to move any product in the catalogue into a van at
      // no charge, with no manager ever seeing it.
      //
      // It runs here because the lines' items are already loaded for the tax
      // overwrite above, and inside the transaction, so a concurrent edit that
      // unflags an item cannot slip a document past it.
      if (CONTAINER_KINDS.has(dto.transKind)) {
        await this.enforceContainerLines(dto, items);
      }

      const settingsView = await this.settings.get().catch(() => null);
      const taxMode: TaxMode =
        settingsView?.taxCalcMethod === 'INCLUSIVE' ? 'INCLUSIVE' : 'EXCLUSIVE';

      // ── Customer tax exemption ────────────────────────────────────────────
      // Resolved ONCE here, from the customer record, then frozen onto the
      // header. Every voucher for an exempt customer is an exempt voucher: the
      // rep does not choose it and cannot forget it.
      //
      // A RETURN is deliberately NOT re-evaluated against the customer's current
      // status — it inherits the snapshot of the sale it reverses, so refunding
      // an exempt invoice stays exempt after the certificate lapses. Without
      // that, a late return refunds tax that was never charged.
      const exemption = await this.resolveExemption(em, dto);
      if (exemption.isTaxExempt) {
        for (const line of dto.transactions) {
          const rate = (Number(line.taxPercentage) || 0) / 100;
          // INCLUSIVE prices CONTAIN the tax, so zeroing the rate alone would
          // leave the exempt customer paying the taxed price with a 0.000 tax
          // line — they would gain nothing from the exemption. Strip the tax
          // content out of the price instead, which is the ERP's
          // REMOVE_INCLUDED_TAX behaviour (organizations.tax_exempt_inclusive_
          // price_behavior) and its default. Under EXCLUSIVE the price never
          // held tax, so the price is untouched and only the rate drops.
          if (taxMode === 'INCLUSIVE' && rate > 0 && !exemption.inherited) {
            const gross = Number(line.unitPrice) || 0;
            line.unitPrice = (gross / (1 + rate)).toFixed(3);
          }
          line.taxPercentage = '0';
        }
      }

      this.validateLines(dto.transactions);

      // ── Tobacco tax resolution (SALE only, when the master toggle is ON) ──────
      // For a tobacco line, normal GST is BYPASSED (calc runs it at 0%) and the
      // tobacco NET tax is added on top afterwards. Resolve each line's profile
      // now so an unconfigured tobacco item fails fast. Aligned 1:1 with lines.
      const tobaccoEnabled = settingsView?.tobaccoTaxEnabled === true && dto.transKind === 'SALE';
      const tobaccoLines = await this.resolveTobaccoLines(em, dto, items, tobaccoEnabled);

      // Canonical money engine (voucher-calc.ts) — fils-integer tax + discount in
      // the seller's INCLUSIVE/EXCLUSIVE mode. Line discount = % + value (stacked);
      // ONE header discount (% or value) distributed across lines PRE-tax. This is
      // the single spec the app + ERP conform to (docs/VOUCHER-CALC-SPEC.md).
      const calc = calcVoucher({
        taxMode,
        headerDiscountPct: Number(dto.totalDiscountPercentage ?? 0) || 0,
        headerDiscountFils: toFils(dto.totalDiscountValue ?? 0),
        lines: dto.transactions.map((l, i) => ({
          unitPriceFils: toFils(l.unitPrice),
          qty: Number(l.itemQty) || 0,
          lineDiscountPct: Number(l.discountPercentage ?? 0) || 0,
          lineDiscountFils: toFils(l.discountValue ?? 0),
          // Tobacco lines: GST bypassed (net tobacco tax replaces it, added on top).
          taxRatePct: tobaccoLines[i] ? 0 : Number(l.taxPercentage ?? 0) || 0,
        })),
      });

      // Per-line tobacco tax (fils). Computed on base pieces so per-piece excise
      // is correct; base = qtyOfUnit × unitBaseQty, unit/consumer prices per piece.
      const tobaccoResults = dto.transactions.map((line, i) => {
        const ctx = tobaccoLines[i];
        if (!ctx) return null;
        const unitFactor = line.unitBaseQty && line.unitBaseQty > 0 ? line.unitBaseQty : 1;
        const baseQty = (Number(line.itemQty) || 0) * unitFactor;
        return calculateTobaccoTax({
          quantity: baseQty,
          unitPrice: Math.round(toFils(line.unitPrice) / unitFactor),
          consumerPrice: ctx.consumerPerPieceFils,
          profile: ctx.profile,
        });
      });
      const tobaccoTaxTotalFils = tobaccoResults.reduce((s, r) => s + (r?.netTaxAmount ?? 0), 0);

      // Tobacco tax is added ON TOP of the sale only in EXCLUSIVE mode; see the
      // netTotal comment below.
      const tobaccoOnTopFils = taxMode === 'INCLUSIVE' ? 0 : tobaccoTaxTotalFils;

      // Per-line results aligned 1:1 with dto.transactions.
      const computed = dto.transactions.map((line, i) => ({ line, res: calc.lines[i] }));

      const saleLoc = saleLocationOf(dto);
      const header = em.getRepository(VoucherHeader).create({
        voucherNumber: dto.voucherNumber,
        transKind: dto.transKind,
        userCode: dto.userCode,
        customerNumber: dto.customerNumber ?? null,
        vendorNumber: dto.vendorNumber ?? null,
        referenceVoucherNumber,
        inDate: dto.inDate ? new Date(dto.inDate) : new Date(),
        // Where the rep stood when this was saved. Pair-or-nothing; see
        // saleLocationOf(). Named explicitly rather than spread, because a
        // spread makes TypeScript pick create()'s array overload.
        saleLat: saleLoc.saleLat,
        saleLng: saleLoc.saleLng,
        total: filsToJod(calc.totalNetFils), // net (tax base)
        // totalTax always reports the full tobacco tax content, informationally.
        totalTax: filsToJod(calc.totalTaxFils + tobaccoTaxTotalFils), // GST + tobacco net
        // ...but the grand total only ADDS it under EXCLUSIVE. Under INCLUSIVE the
        // entered price already contains the tobacco tax, so adding it again
        // double-charges the customer: the rep's phone showed the price as typed
        // while the saved voucher was higher by the whole tobacco tax. Matches
        // InvoiceTaxCalculator on the app and the ERP's own invoice builder,
        // which gate the same way on the document tax mode.
        netTotal: filsToJod(calc.grandTotalFils + tobaccoOnTopFils), // grand total (with tax)
        totalDiscountValue: filsToJod(calc.headerDiscountFils),
        totalDiscountPercentage: (dto.totalDiscountPercentage ?? '0').toString(),
        appliedOfferIds: dto.appliedOfferIds ?? [],
        notes: dto.notes?.trim() || null,
        isPosted: dto.isPosted ?? false,
        isEdit: false,
        // Frozen here and never recalculated — the document keeps the tax
        // treatment it was issued under, whatever happens to the certificate.
        isTaxExempt: exemption.isTaxExempt,
        taxExemptionSource: exemption.source,
        taxExemptionNumber: exemption.number,
        taxExemptionReason: exemption.reason,
        taxExemptionType: exemption.type,
        taxExemptionAppliedAt: exemption.isTaxExempt ? new Date() : null,
      });
      await em.getRepository(VoucherHeader).save(header);

      // Resolve each line's sign from its OWN trans_kind (falling back to the
      // header), caching lookups so a multi-line voucher hits the DB once/kind.
      const signCache = new Map<string, number>([[tk.transKind, tk.sign]]);
      const resolveSign = async (kind: string): Promise<number> => {
        if (!signCache.has(kind)) {
          signCache.set(kind, (await this.loadTransKind(em, kind)).sign);
        }
        return signCache.get(kind)!;
      };

      // First pass: resolve each line's unit, the pool it moves, and the
      // movement itself (qty always in base pieces).
      const prepared = [];
      for (const { line, res } of computed) {
        const lineKind = line.transKind ?? dto.transKind;
        const itemUnit = await this.resolveItemUnit(em, line);
        // A variant unit owns its own pool; a packaging unit converts into the
        // item's base pool, which is what '' means.
        const stockUnitCode = itemUnit?.isStockUnit ? itemUnit.unit?.code ?? '' : '';
        // The factor is the RESOLVED item_units.qty, never a number the client
        // chose — unitBaseQty survives only as a fallback for builds that send
        // no resolvable unit at all.
        const unitFactor = itemUnit
          ? Math.max(1, itemUnit.qty)
          : line.unitBaseQty && line.unitBaseQty > 0
            ? line.unitBaseQty
            : 1;
        const qtyOfUnit = Number(line.itemQty);
        const baseQty = qtyOfUnit * unitFactor;
        const sign = await resolveSign(lineKind);
        const move = this.resolveStockMovement(line, baseQty, sign, isTransferVoucher);
        prepared.push({
          line,
          res,
          lineKind,
          itemUnit,
          stockUnitCode,
          unitFactor,
          qtyOfUnit,
          baseQty,
          move,
        });
      }

      // Don't allow a sale/out/transfer-out to drive a POOL negative. Two lines
      // of the same item in the same unit still aggregate here; two lines in
      // different units are different goods and are checked apart.
      const need = new Map<
        string,
        {
          itemNumber: string;
          stockUnitCode: string;
          unitLabel: string | null;
          store: string;
          qty: number;
        }
      >();
      for (const p of prepared) {
        if (!p.move.fromStoreNumber) continue;
        const key = poolKey(
          p.line.itemNumber,
          p.stockUnitCode,
          p.move.fromStoreNumber,
        );
        const acc = need.get(key);
        if (acc) {
          acc.qty += p.baseQty;
          continue;
        }
        need.set(key, {
          itemNumber: p.line.itemNumber,
          stockUnitCode: p.stockUnitCode,
          unitLabel: p.itemUnit?.unit?.nameAr || p.itemUnit?.unit?.code || null,
          store: p.move.fromStoreNumber,
          qty: p.baseQty,
        });
      }
      // The item_balance view is derived ONLY from posted van vouchers, so it is
      // the truth for a VAN store (whose stock we mint and burn ourselves) but is
      // structurally ~0 for a depot/main-store whose stock was loaded in the ERP
      // and never flowed through a van voucher. A stock-request transfer draws
      // FROM such a depot, and its availability was already validated at approval
      // against live ERP on-hand. Re-checking a depot source against this view
      // rejected every legitimate transfer ("store 1: have 0"). Enforce the local
      // guard only for van source stores; trust the approval-time ERP check for a
      // depot source. (vouchers can't read ERP directly — erp-sync imports this
      // module, so the reverse dependency would be circular.)
      //
      // The same read carries each van's `allow_negative_stock`, because the
      // check below has to ask it: a store switched on is permitted to sell
      // from a pool the ledger says is empty. One read, so the pre-check and
      // the deduction cannot disagree about which stores those are.
      const vanStoreRows: Array<{ n: string; allow_negative: boolean }> =
        await em.query(
          `SELECT w.wh_number AS n, w.allow_negative_stock AS allow_negative
             FROM warehouses w
            WHERE w.wh_number IS NOT NULL
              AND (w.is_van = TRUE
                   OR EXISTS (SELECT 1 FROM reps r WHERE r.van_id = w.id))`,
        );
      const vanStores = new Set<string>(vanStoreRows.map((r) => r.n));
      const negativeAllowedStores = new Set<string>(
        vanStoreRows.filter((r) => r.allow_negative).map((r) => r.n),
      );
      // ── Serialise concurrent vouchers drawing on the SAME pool ────────────
      // The check below reads `item_balance`, a VIEW aggregating posted
      // voucher_transactions. A view cannot be locked, so under READ COMMITTED
      // two vouchers both read "10 available", both pass, and both insert: the
      // van is oversold and nothing says so. Promoting a handset's offline
      // batch makes that routine rather than rare — up to 20 documents for one
      // rep, back to back, and soon from more than one API instance.
      //
      // A transaction-scoped advisory lock per pool gives the check something
      // to hold. It needs no schema, releases on commit or rollback, and
      // contends only between vouchers touching the same (store, item, pool).
      //
      // Locked in a DETERMINISTIC order: two vouchers whose lines name the same
      // two items in opposite order would otherwise deadlock.
      const lockKeys = [...need.values()]
        .filter((n) => vanStores.has(n.store))
        .map((n) => poolKey(n.store, n.itemNumber, n.stockUnitCode))
        .sort();
      for (const key of lockKeys) {
        await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          key,
        ]);
      }

      for (const n of need.values()) {
        if (!vanStores.has(n.store)) continue;
        const available = await this.stockBalance(
          em,
          n.itemNumber,
          n.stockUnitCode,
          n.store,
        );
        // Every store in this loop is a van, so the only remaining question is
        // its own flag. Asked through the shared function rather than reading
        // the set directly, so a third refusal site added later asks the same
        // question in the same words — a flag one path honours and another
        // ignores is worse than no flag, because the setting appears to be on
        // and the refusal still happens.
        const permitted = mayGoNegative({
          warehouseAllowsNegative: negativeAllowedStores.has(n.store),
          isVan: true,
        });
        if (available < n.qty && !permitted) {
          // Name the pool when it is not the base one — otherwise "not enough
          // stock" reads as a lie to a rep staring at a healthy item total.
          const unit = n.stockUnitCode
            ? ` (unit ${n.unitLabel ?? n.stockUnitCode})`
            : '';
          throw new BadRequestException(
            `Not enough stock of ${n.itemNumber}${unit} in store ${n.store}: have ${available}, need ${n.qty}`,
          );
        }
      }

      const txEntities = prepared.map((p, i) => {
        const tob = tobaccoResults[i];
        const ctx = tobaccoLines[i];
        return em.getRepository(VoucherTransaction).create({
          voucherNumber: dto.voucherNumber,
          itemNumber: p.line.itemNumber,
          itemName: p.line.itemName,
          transKind: p.lineKind,
          storeNumber: p.move.storeNumber,
          fromStoreNumber: p.move.fromStoreNumber,
          toStoreNumber: p.move.toStoreNumber,
          // Tobacco lines carry NO GST rate (the tobacco rate lives in the snapshot).
          taxPercentage: tob ? '0' : p.line.taxPercentage ?? '0',
          discountPercentage: p.line.discountPercentage ?? '0',
          // RESOLVED total line discount = own line discount + its share of the
          // header discount (fils). This is exactly what the ERP push needs.
          discountValue: filsToJod(p.res.lineDiscountFils + p.res.headerShareFils),
          itemQty: p.baseQty.toString(),
          unitPrice: (p.line.unitPrice ?? '0').toString(),
          qtyOfUnit: p.qtyOfUnit.toString(),
          unitCode: p.line.unitCode ?? null,
          unitName: p.line.unitName ?? null,
          unitBaseQty: p.unitFactor,
          // The pool this line moves, and the authoritative unit identity behind
          // it. unitCode above stays a display snapshot and is never the key.
          stockUnitCode: p.stockUnitCode,
          itemUnitId: p.itemUnit?.id ?? null,
          signedQty: p.move.signedQty.toString(),
          total: filsToJod(p.res.netFils), // line net (tax base, post-discount)
          // Tobacco line total = discounted net + tobacco NET tax, but ONLY under
          // EXCLUSIVE — under INCLUSIVE the entered price already contains it, so
          // adding it here would make the lines sum higher than the header (which
          // gates the same way). Non-tobacco uses the money engine's line total,
          // which is already tax-inclusive in both modes.
          netTotal: filsToJod(
            tob
              ? p.res.netFils + (taxMode === 'INCLUSIVE' ? 0 : tob.netTaxAmount)
              : p.res.totalFils,
          ),
          // ── Tobacco snapshot (frozen at sale time) ──────────────────────────
          isTobaccoLine: tob !== null,
          tobaccoTaxProfileId: ctx?.profile.id ?? null,
          consumerPriceFils: tob ? ctx!.consumerPerPieceFils : null,
          consumerValueFils: tob?.consumerValue ?? null,
          tobaccoTaxBaseFils: tob?.taxBaseAmount ?? null,
          tobaccoSalesTaxRate: ctx?.profile.salesTaxRate ?? null,
          tobaccoSalesTaxFils: tob?.salesTaxAmount ?? 0,
          tobaccoSpecialTaxCalcType: ctx?.profile.specialTaxCalculationType ?? null,
          tobaccoSpecialTaxRate: ctx?.profile.specialTaxRate ?? null,
          tobaccoSpecialTaxFixedFils: ctx?.profile.specialTaxFixedAmount ?? null,
          tobaccoSpecialTaxFils: tob?.specialTaxAmount ?? 0,
          tobaccoWithheldTaxCalcType: ctx?.profile.withheldTaxCalculationType ?? null,
          tobaccoWithheldTaxRate: ctx?.profile.withheldTaxRate ?? null,
          tobaccoWithheldTaxFixedFils: ctx?.profile.withheldTaxAmount ?? null,
          tobaccoWithheldTaxFils: tob?.withheldTaxAmount ?? 0,
          tobaccoGrossTaxFils: tob?.grossTaxAmount ?? 0,
          tobaccoNetTaxFils: tob?.netTaxAmount ?? 0,
          tobaccoCalcDetails: tob
            ? (tob.calculationDetails as unknown as Record<string, unknown>)
            : null,
        });
      });
      await em.getRepository(VoucherTransaction).save(txEntities);

      // An ORDER settles on account unless the caller says otherwise.
      //
      // A customer order is a promise to deliver, not a counter sale — nobody
      // hands over money when it is taken, so CREDIT is what it actually is.
      // Until now an order was stored with no payment row at all, and every
      // reader had to infer the type from that absence: the cash-flow report
      // reads "no method" as credit, the receipt prints a blank, and the two
      // agree only by coincidence. Recording it makes the answer explicit and
      // identical everywhere, and it is a DEFAULT, not a rule — an order that
      // arrives with its own payment lines keeps them.
      //
      // Safe against the credit machinery on purpose: enforceCreditLimit and
      // applyCreditVoucherToDebt both act on SALE (and RETURN for the debt), so
      // this neither consumes the customer's limit nor moves their balance. An
      // order reserves stock; the receivable is born when it becomes a sale.
      const paymentRows =
        dto.payments?.length
          ? dto.payments
          : dto.transKind === 'ORDER'
            ? // netTotal, not total: a payment row carries what the customer owes
              // (grand total WITH tax), which is what every existing sale row does.
              // `total` is the tax base and would under-state the receivable.
              [{ amount: String(header.netTotal ?? 0), paymentType: 'CREDIT' as const }]
            : [];

      if (paymentRows.length) {
        const payments = paymentRows.map((p) =>
          em.getRepository(Payment).create({
            voucherNumber: dto.voucherNumber,
            amount: p.amount,
            paymentDate:
              'paymentDate' in p && p.paymentDate ? new Date(p.paymentDate) : new Date(),
            fromAcc: 'fromAcc' in p ? (p.fromAcc ?? null) : null,
            toAcc: 'toAcc' in p ? (p.toAcc ?? null) : null,
            paymentType: p.paymentType,
          }),
        );
        await em.getRepository(Payment).save(payments);
      }

      // AR: a credit voucher moves the customer's outstanding debt. Inside the
      // transaction, because a credit sale whose debt is not recorded is not a
      // credit sale. (The ERP mirror later reconciles total_debt to the
      // authoritative ERP balance; this keeps the dashboard honest until then.)
      await this.applyCreditVoucherToDebt(em, dto);

      // ── Tell the ERP, inside this transaction ────────────────────────────
      // The enqueue used to happen AFTER the commit, via an in-process event
      // (`erp.voucher.posted` → ErpSyncService.onVoucherPosted → enqueue). A
      // crash, a redeploy, or a throw in any of the four awaits in between left
      // a posted sale that was never queued — and nothing anywhere looked for
      // one. The row now commits with the voucher or not at all.
      //
      // Deliberately allowed to throw: a sale the ERP will never hear about has
      // not fully happened, so it takes the whole document down with it rather
      // than committing into a silence somebody discovers at month end.
      if (erpEnabled && header.isPosted) {
        const kind = outboxKindForVoucher(header.transKind, header.voucherNumber);
        if (kind) await enqueueOutboxWithin(em, kind, header.voucherNumber);
      }

      return em.getRepository(VoucherHeader).findOneOrFail({
        where: { id: header.id },
        relations: { transactions: true, payments: true },
      });
    });
  }

  /**
   * Post a voucher: lock it and reflect its lines on the salesman's van stock
   * (out for SALE/TRANSFER_OUT, in for RETURN/TRANSFER_IN, reserve for ORDER).
   */
  async post(id: string): Promise<VoucherHeader> {
    const erpEnabled = await this.settings
      .getErpConfig()
      .then((c) => c.enabled)
      .catch(() => false);

    const result = await this.dataSource.transaction(async (em) => {
      const header = await em.getRepository(VoucherHeader).findOne({
        where: { id },
        relations: { transactions: true },
      });
      if (!header) throw new NotFoundException(`Voucher ${id} not found`);
      if (header.isPosted) {
        throw new ConflictException('Voucher already posted');
      }
      header.isPosted = true;
      await em.getRepository(VoucherHeader).save(header);

      // Damaged/expired returns are quarantined — they do NOT re-enter sellable
      // van stock. When the feature is on, EVERY return is damaged/expired (the app
      // limits the reason), so a RETURN routes to the damaged ledger instead of the
      // van's sellable 'in'. See docs/SPEC-damaged-expired-returns.md.
      const toDamaged =
        header.transKind === 'RETURN' && (await this.settings.damagedReturnsEnabled());
      const effect = VAN_EFFECT[header.transKind];
      if (toDamaged) {
        const rep = await this.resolveRep(em, header.userCode);
        if (rep) {
          for (const line of header.transactions ?? []) {
            await this.applyLineToDamaged(em, rep.id, line);
          }
        }
      } else if (effect) {
        const rep = await this.resolveRep(em, header.userCode);
        if (rep) {
          for (const line of header.transactions ?? []) {
            await this.applyLineToVan(em, rep.id, line, effect);
          }
        }
      }

      // Queued inside THIS transaction, like create()'s posted path — critical
      // for the create-then-post flows (TRANSFER, and any draft posted later),
      // which would otherwise never reach the ERP outbox at all.
      if (erpEnabled) {
        const kind = outboxKindForVoucher(header.transKind, header.voucherNumber);
        if (kind) await enqueueOutboxWithin(em, kind, header.voucherNumber);
      }

      return em.getRepository(VoucherHeader).findOneOrFail({
        where: { id },
        relations: { transactions: true, payments: true },
      });
    });
    // The event still fires, for the realtime bridge and the cash-account
    // listener. It no longer carries the ERP enqueue — that committed with the
    // voucher above, so there is no window in which a posted document is
    // unqueued.
    this.events.emit('erp.voucher.posted', {
      voucherNumber: result.voucherNumber,
      transKind: result.transKind,
    });
    return result;
  }

  /**
   * Fulfil an ORDER: release its reservation and ship the goods from the van
   * (reserved -= qty, quantity -= qty) — or, when a SALE referencing it already
   * shipped them, release the reservation only. Idempotent via `is_fulfilled`.
   */
  async fulfill(id: string): Promise<VoucherHeader> {
    return this.dataSource.transaction(async (em) => {
      const header = await em.getRepository(VoucherHeader).findOne({
        where: { id },
        relations: { transactions: true },
      });
      if (!header) throw new NotFoundException(`Voucher ${id} not found`);
      if (header.transKind !== 'ORDER') {
        throw new BadRequestException('Only ORDER vouchers can be fulfilled');
      }
      if (!header.isPosted) {
        throw new BadRequestException('Post the order before fulfilling it');
      }
      if (header.isFulfilled) {
        throw new ConflictException('Order already fulfilled');
      }

      // Converted to a sale ("convert to sale" on the dashboard, "delivered" for a
      // store order)? Then that SALE already took the goods off the van when it
      // posted, and fulfilling only releases the hold. Shipping them again here
      // took every converted order off the van twice.
      const soldBySale = await em.getRepository(VoucherHeader).exist({
        where: { referenceVoucherNumber: header.voucherNumber, transKind: 'SALE' },
      });
      const rep = await this.resolveRep(em, header.userCode);
      if (rep) {
        for (const line of header.transactions ?? []) {
          const product = await em
            .getRepository(ItemCart)
            .findOne({ where: { itemNumber: line.itemNumber } });
          if (!product) continue;
          const qty = Math.round(Number(line.itemQty) || 0);
          if (qty <= 0) continue;
          if (soldBySale) {
            await em.query(
              `UPDATE van_stock
                  SET reserved    = GREATEST(0, reserved - $4),
                      snapshot_at = now()
                WHERE rep_id = $1 AND product_id = $2 AND stock_unit_code = $3`,
              [rep.id, product.id, line.stockUnitCode ?? '', qty],
            );
            continue;
          }
          // Releasing the reservation and shipping the goods, atomically and in
          // the database — the read-modify-write this replaces lost one of two
          // concurrent fulfilments of the same pool.
          //
          // GREATEST(0, …) is kept HERE, unlike applyLineToVan: a reservation
          // that no longer covers the line is a bookkeeping artefact of an order
          // placed before the stock moved, not an overdraft, and refusing the
          // fulfilment of goods the rep has already handed over would strand the
          // order. The quantity leg is floored for the same reason.
          await em.query(
            `UPDATE van_stock
                SET reserved    = GREATEST(0, reserved - $4),
                    quantity    = GREATEST(0, quantity - $4),
                    snapshot_at = now()
              WHERE rep_id = $1 AND product_id = $2 AND stock_unit_code = $3`,
            [rep.id, product.id, line.stockUnitCode ?? '', qty],
          );
        }
      }

      header.isFulfilled = true;
      await em.getRepository(VoucherHeader).save(header);
      return em.getRepository(VoucherHeader).findOneOrFail({
        where: { id },
        relations: { transactions: true, payments: true },
      });
    });
  }

  /**
   * Cancel a confirmed (posted) ORDER that was never delivered — the store's office
   * cancels a store order after the salesman confirmed it. Releases its hold on the
   * salesman's van, takes it out of the ERP queue if it has not gone yet, and removes
   * the voucher. Returns whether the ERP already has it as a sales order: the ERP
   * has no cancel for those, so someone must cancel it there by hand.
   */
  async cancelPostedOrder(id: string): Promise<{ erpSent: boolean }> {
    return this.dataSource.transaction(async (em) => {
      const header = await em.getRepository(VoucherHeader).findOne({
        where: { id },
        relations: { transactions: true },
      });
      if (!header) throw new NotFoundException(`Voucher ${id} not found`);
      if (header.transKind !== 'ORDER') {
        throw new BadRequestException('Only ORDER vouchers can be cancelled');
      }
      if (!header.isPosted) {
        throw new BadRequestException('The order is not confirmed: delete it instead');
      }
      if (header.isFulfilled) {
        throw new ConflictException('Order already delivered');
      }

      const rep = await this.resolveRep(em, header.userCode);
      if (rep) {
        for (const line of header.transactions ?? []) {
          const product = await em
            .getRepository(ItemCart)
            .findOne({ where: { itemNumber: line.itemNumber } });
          if (!product) continue;
          const qty = Math.round(Number(line.itemQty) || 0);
          if (qty <= 0) continue;
          await em.query(
            `UPDATE van_stock
                SET reserved    = GREATEST(0, reserved - $4),
                    snapshot_at = now()
              WHERE rep_id = $1 AND product_id = $2 AND stock_unit_code = $3`,
            [rep.id, product.id, line.stockUnitCode ?? '', qty],
          );
        }
      }

      // Not sent yet: drop it from the queue. Sent: it stays, the ERP has it.
      await em.query(
        `DELETE FROM erp_outbox WHERE kind = 'SALES_ORDER' AND ref = $1 AND status <> 'posted'`,
        [header.voucherNumber],
      );
      const left: Array<{ n: string }> = await em.query(
        `SELECT count(*)::text AS n FROM erp_outbox WHERE kind = 'SALES_ORDER' AND ref = $1 AND status = 'posted'`,
        [header.voucherNumber],
      );
      await em.getRepository(VoucherHeader).softDelete(header.id);
      return { erpSent: Number(left[0]?.n ?? 0) > 0 };
    });
  }

  /**
   * Log the customer call behind a voucher.
   *
   * Best-effort by design: a voucher is money and a visit is reporting, so a
   * failure here must never roll back or fail the sale. It is logged and the
   * next call re-records it.
   *
   * Only for kinds that mean a rep stood in front of a customer — a warehouse
   * transfer or a stock adjustment is not a visit.
   */
  private async recordSaleVisit(
    dto: CreateVoucherDto,
    saleLoc: { saleLat: number | null; saleLng: number | null },
  ): Promise<void> {
    if (!dto.customerNumber) return;
    if (!VISIT_KINDS.has(dto.transKind)) return;
    try {
      const rep = await this.resolveRep(this.dataSource.manager, dto.userCode);
      if (!rep) return;
      const customer = await this.dataSource
        .getRepository(Customer)
        .findOne({ where: { customerNumber: dto.customerNumber } });
      if (!customer) return;
      await this.customersService.recordVisit({
        customerId: customer.id,
        repId: rep.id,
        visitedAt: dto.inDate ? new Date(dto.inDate) : new Date(),
        // A RETURN still means the rep called; it just did not sell.
        hadSale: dto.transKind === 'SALE',
        lat: saleLoc.saleLat,
        lng: saleLoc.saleLng,
      });
    } catch (e) {
      this.logger.warn(
        `visit not recorded for ${dto.customerNumber}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** Resolve the rep (van owner) behind a voucher's userCode. */
  private async resolveRep(
    em: EntityManager,
    userCode: string,
  ): Promise<Rep | null> {
    const user = await em
      .getRepository(User)
      .findOne({ where: { userNumber: userCode } });
    if (!user) return null;
    return em.getRepository(Rep).findOne({ where: { userId: user.id } });
  }

  /**
   * Apply a single line to the rep's `van_stock` row.
   *
   * ## Why this is one statement
   *
   * It used to be `findOne` → mutate in JS → `save`. That is a read-modify-write
   * with no row lock: two vouchers for the same pool both read `quantity = 10`,
   * one writes 7, the other writes 6, and the second commit wins. Three pieces
   * left the van and the ledger says four did.
   *
   * `ON CONFLICT DO UPDATE` takes the row lock for the rest of the transaction
   * and computes the new value **in the database** from a relative delta, so the
   * second voucher applies its change to the committed figure rather than to a
   * stale read.
   *
   * ## Why a refusal, not a clamp
   *
   * The old code wrote `Math.max(0, quantity - qty)`, which silently absorbed an
   * overdraft. That erased the only signal that stock accounting had broken, at
   * the exact moment it broke. The `WHERE` guard below instead makes the update
   * affect zero rows, which becomes a thrown error the caller must deal with.
   *
   * Note this runs on the draft-`post()` path only. A mobile voucher created
   * already-posted moves stock through `voucher_transactions` (and therefore the
   * `item_balance` ledger) and never reaches here — see
   * docs/SPEC-stock-write-integrity.md for why that split is itself a defect.
   */
  private async applyLineToVan(
    em: EntityManager,
    repId: string,
    line: VoucherTransaction,
    effect: 'in' | 'out' | 'reserve',
  ): Promise<void> {
    // Does this rep's own van permit a negative?
    //
    // Asked here rather than passed down, because this is the LAST gate: the
    // pre-check above can pass a line that this guard then refuses, and the
    // caller would see INSUFFICIENT_STOCK for a sale the policy had just
    // allowed. That is precisely the "one path honours the setting, another
    // ignores it" failure the ERP's own notes describe, and it looks to the
    // next person like the feature is broken rather than like a path forgot to
    // ask.
    const vanRows: Array<{ allow_negative: boolean; is_van: boolean }> =
      await em.query(
        `SELECT w.allow_negative_stock AS allow_negative, w.is_van AS is_van
           FROM reps r JOIN warehouses w ON w.id = r.van_id
          WHERE r.id = $1
          LIMIT 1`,
        [repId],
      );
    const allowNegative = mayGoNegative({
      warehouseAllowsNegative: vanRows[0]?.allow_negative === true,
      // A rep with no van row attached resolves to no store, and an unknown
      // store is never a van — so it keeps the guard.
      isVan: vanRows[0]?.is_van === true,
    });
    const product = await em
      .getRepository(ItemCart)
      .findOne({ where: { itemNumber: line.itemNumber } });
    if (!product) return; // unknown product → nothing to move
    const qty = Math.round(Number(line.itemQty) || 0);
    if (qty <= 0) return;

    // One van row per pool: a variant unit's stock is not the item's stock.
    const stockUnitCode = line.stockUnitCode ?? '';
    const qtyDelta = effect === 'in' ? qty : effect === 'out' ? -qty : 0;
    const reservedDelta = effect === 'reserve' ? qty : 0;
    const loadedAt = effect === 'in' ? new Date() : null;

    const updated: unknown[] = await em.query(
      `INSERT INTO van_stock (rep_id, product_id, stock_unit_code,
                              quantity, reserved, loaded_at, snapshot_at)
       VALUES ($1, $2, $3, GREATEST($4, 0), GREATEST($5, 0), $6, now())
       ON CONFLICT (rep_id, product_id, stock_unit_code) DO UPDATE
          SET quantity    = van_stock.quantity + $4,
              reserved    = van_stock.reserved + $5,
              loaded_at   = COALESCE($6, van_stock.loaded_at),
              snapshot_at = now()
        ${allowNegative ? '' : `WHERE van_stock.quantity + $4 >= 0
          AND van_stock.reserved + $5 >= 0`}
       RETURNING quantity, (xmax = 0) AS inserted`,
      [repId, product.id, stockUnitCode, qtyDelta, reservedDelta, loadedAt],
    );

    // A pool with NO ROW is refused even where negatives are allowed.
    //
    // The insert clamps a fresh row with GREATEST(delta, 0), and that clamp is
    // right: going below zero from nothing is not "the balance is stale", it is
    // "this item was never loaded onto this van". But the pre-check no longer
    // catches it for a permitted store — it only knows the ledger reads zero,
    // which is what a missing pool and an empty pool both look like — so
    // without this the sale would post against a silent 0 instead of the
    // negative it asked for. A wrong number nobody can see is the one outcome
    // this whole feature exists to avoid.
    //
    // `xmax = 0` is true only on the inserted row, which is how an upsert says
    // which half of itself ran.
    const insertedFresh = (updated[0] as { inserted?: boolean } | undefined)?.inserted === true;
    if (allowNegative && qtyDelta < 0 && insertedFresh) {
      const unit = stockUnitCode ? ` (unit ${stockUnitCode})` : '';
      throw new ConflictException({
        code: 'INSUFFICIENT_STOCK',
        message:
          `${line.itemNumber}${unit} is not loaded on this van, so it cannot be ` +
          `sold below zero: need ${qty}.`,
        itemNumber: line.itemNumber,
        stockUnitCode,
        requested: qty,
      });
    }

    // Zero rows means the guard refused it: the row exists and the delta would
    // drive it negative. (An insert can't be refused — a fresh row starts at the
    // clamped value — but an `out` against a pool with no row at all is exactly
    // what the availability check upstream already rejects.)
    if (updated.length === 0) {
      const unit = stockUnitCode ? ` (unit ${stockUnitCode})` : '';
      throw new ConflictException({
        code: 'INSUFFICIENT_STOCK',
        message:
          `Not enough van stock of ${line.itemNumber}${unit} to post this line: ` +
          `need ${qty}.`,
        itemNumber: line.itemNumber,
        stockUnitCode,
        requested: qty,
      });
    }
  }

  /** Accrue a returned line into the rep's damaged (quarantine) inventory. */
  private async applyLineToDamaged(
    em: EntityManager,
    repId: string,
    line: VoucherTransaction,
  ): Promise<void> {
    const product = await em
      .getRepository(ItemCart)
      .findOne({ where: { itemNumber: line.itemNumber } });
    if (!product) return;
    const qty = Math.round(Number(line.itemQty) || 0);
    if (qty <= 0) return;

    // Same atomic upsert as applyLineToVan, for the same reason: two returns of
    // the same item in one promoted batch used to lose one of the increments.
    // No guard is needed — this ledger only ever accrues.
    const stockUnitCode = line.stockUnitCode ?? '';
    await em.query(
      `INSERT INTO damaged_stock (rep_id, product_id, stock_unit_code, quantity, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (rep_id, product_id, stock_unit_code) DO UPDATE
          SET quantity   = damaged_stock.quantity + $4,
              updated_at = now()`,
      [repId, product.id, stockUnitCode, qty],
    );
  }

  async update(
    id: string,
    patch: Partial<Pick<VoucherHeader, 'totalDiscountValue' | 'totalDiscountPercentage' | 'customerNumber' | 'vendorNumber'>>,
  ): Promise<VoucherHeader> {
    const header = await this.findOneOrThrow(id);
    if (header.isPosted) {
      throw new ForbiddenException('Cannot edit a posted voucher');
    }
    Object.assign(header, patch, { isEdit: true });
    return this.headersRepo.save(header);
  }

  /**
   * Just enough of a voucher to answer "whose sale is this, and has its QR
   * arrived?" — for the handset asking again while it holds the receipt.
   *
   * Narrow on purpose: `findOneOrThrow` keys off the uuid and pulls the lines
   * and payments with it, which is a lot of rows to move for two columns on a
   * request a rep is waiting on.
   */
  async jofotaraSnapshot(voucherNumber: string): Promise<{
    userCode: string;
    transKind: string;
    jofotaraQrCode: string | null;
    jofotaraStatus: string | null;
  } | null> {
    const row = await this.headersRepo.findOne({
      where: { voucherNumber },
      select: {
        voucherNumber: true,
        userCode: true,
        transKind: true,
        jofotaraQrCode: true,
        jofotaraStatus: true,
      },
    });
    if (!row) return null;
    return {
      userCode: row.userCode,
      transKind: row.transKind,
      jofotaraQrCode: row.jofotaraQrCode ?? null,
      jofotaraStatus: row.jofotaraStatus ?? null,
    };
  }

  async findOneOrThrow(id: string): Promise<VoucherHeader> {
    const header = await this.headersRepo.findOne({
      where: { id },
      relations: { transactions: true, payments: true },
    });
    if (!header) {
      throw new NotFoundException(`Voucher ${id} not found`);
    }
    return header;
  }

  async list(
    q: ListVouchersQueryDto = {},
    visibleRepIds: string[] | null = null,
  ): Promise<
    Array<
      VoucherHeader & {
        storeNumber: string | null;
        customerName: string | null;
        creditTotal: string;
        paymentType: string | null;
      }
    >
  > {
    const qb = this.headersRepo
      .createQueryBuilder('h')
      .leftJoin(
        'voucher_transactions',
        'vt',
        'vt.voucher_number = h.voucher_number',
      )
      .leftJoin('customers', 'cust', 'cust.customer_number = h.customer_number')
      .addSelect(
        'MIN(COALESCE(vt.store_number, vt.from_store_number, vt.to_store_number))',
        'storeNumber',
      )
      .addSelect('MIN(COALESCE(cust.name_ar, cust.name_en))', 'customerName')
      // Portion of the voucher settled ON ACCOUNT (CREDIT payments), major units.
      // The account statement uses this so cash/cheque/transfer sales — settled at
      // point of sale — never post to the customer's receivable ledger.
      .addSelect(
        `COALESCE((SELECT SUM(p.amount) FROM payments p
           WHERE p.voucher_number = h.voucher_number AND p.payment_type = 'CREDIT'), 0)`,
        'creditTotal',
      )
      // HOW it was settled — CASH | CHEQUE | TRANSFER | CREDIT.
      //
      // creditTotal says how much stayed on account, which answers the statement's
      // question but not the report's: a rep filtering their vouchers by "cheque"
      // cannot get there from an amount. The header carries no payment type of its
      // own, so it comes from the payment lines, largest first — the handset writes
      // exactly one line per voucher, so for anything a van created this is that
      // line, and for a split posted at the office it is the dominant one rather
      // than an arbitrary pick.
      .addSelect(
        `(SELECT p.payment_type FROM payments p
           WHERE p.voucher_number = h.voucher_number
           ORDER BY p.amount DESC LIMIT 1)`,
        'paymentType',
      )
      .groupBy('h.id')
      .orderBy('h.in_date', 'DESC');

    // Scope by WHO MADE the voucher, not who the customer belongs to: the
    // question a supervisor's report answers is "what did my salesmen do",
    // and a rep can sell to a customer assigned to someone else. The link is
    // userCode → users.user_number → reps.user_id, since the header carries no
    // rep id of its own.
    if (visibleRepIds !== null) {
      qb.leftJoin('users', 'vu', 'vu.user_number = h.user_code')
        .leftJoin('reps', 'vrep', 'vrep.user_id = vu.id');
      if (visibleRepIds.length === 0) {
        // Scoped to nobody — return nothing rather than everything.
        qb.andWhere('1 = 0');
      } else {
        qb.andWhere('vrep.id IN (:...visibleRepIds)', { visibleRepIds });
      }
    }

    if (q.transKind) {
      // Accept a single kind or a comma list (SALE,RETURN,ORDER) for the
      // Operations hub sub-tabs.
      const kinds = q.transKind
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      if (kinds.length === 1) {
        qb.andWhere('h.trans_kind = :tk', { tk: kinds[0] });
      } else if (kinds.length > 1) {
        qb.andWhere('h.trans_kind IN (:...tks)', { tks: kinds });
      }
    }
    if (q.userCode) qb.andWhere('h.user_code = :uc', { uc: q.userCode });
    if (q.customerNumber)
      qb.andWhere('h.customer_number = :cn', { cn: q.customerNumber });
    if (q.voucherNumber)
      qb.andWhere('h.voucher_number = :vn', { vn: q.voucherNumber });
    if (q.dateFrom) qb.andWhere('h.in_date >= :df', { df: q.dateFrom });
    if (q.dateTo) qb.andWhere('h.in_date < (:dt::date + 1)', { dt: q.dateTo });
    if (q.store) {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM voucher_transactions s
           WHERE s.voucher_number = h.voucher_number
             AND :st IN (s.store_number, s.from_store_number, s.to_store_number))`,
        { st: q.store },
      );
    }

    const { entities, raw } = await qb.getRawAndEntities();
    return entities.map((e, i) => ({
      ...e,
      storeNumber: (raw[i]?.storeNumber as string | null) ?? null,
      customerName: (raw[i]?.customerName as string | null) ?? null,
      creditTotal: String(raw[i]?.creditTotal ?? '0'),
      paymentType: (raw[i]?.paymentType as string | null) ?? null,
    }));
  }

  async remove(id: string): Promise<void> {
    const header = await this.findOneOrThrow(id);
    if (header.isPosted) {
      throw new ForbiddenException('Cannot delete a posted voucher');
    }
    await this.headersRepo.softDelete(id);
  }

  // ---- Cheques --------------------------------------------------------------

  createCheque(dto: CreateChequeDto): Promise<PaymentCheque> {
    return this.chequesRepo.save(this.chequesRepo.create(dto));
  }

  listCheques(): Promise<PaymentCheque[]> {
    return this.chequesRepo.find({ order: { dueDate: 'ASC' } });
  }

  async removeCheque(id: string): Promise<void> {
    const res = await this.chequesRepo.softDelete(id);
    if (!res.affected) {
      throw new NotFoundException(`Cheque ${id} not found`);
    }
  }

  // ---- helpers --------------------------------------------------------------

  /**
   * Decide which stock(s) a line moves and the legacy signed_qty:
   *   - TRANSFER line → out of fromStore, into toStore (both required, distinct)
   *   - sign < 0 (SALE/…) → out of the line's store
   *   - sign > 0 (RETURN/…) → into the line's store
   *   - sign = 0 (ORDER/PAYMENT/ADJUSTMENT) → no stock movement
   * signedQty is kept for backward compatibility; the item_balance view now
   * reads from_store_number/to_store_number, so transfers carry signedQty = 0.
   */
  /**
   * Preview the next voucher number WITHOUT consuming the sequence — peeks
   * `last_value`/`is_called` so the dashboard can show the real number before
   * saving. The created voucher gets this same number (single-cashier safe).
   */
  /**
   * Consume the next serial for (kind, store) and return it — used by the sync
   * inbox to hand the mobile app an authoritative number at intake, so a client
   * can never choose a colliding number.
   */
  async reserveVoucherNumber(transKind: string, store: string): Promise<string> {
    return this.dataSource.transaction((em) =>
      this.nextVoucherNumber(em, transKind, store),
    );
  }

  /** The store number of a rep's van (rep.van_id → warehouse) — null if unlinked. */
  async resolveRepVanStore(repId: string): Promise<string | null> {
    const rows: Array<{ wh_number: string }> = await this.dataSource.query(
      `SELECT w.wh_number FROM reps r
         JOIN warehouses w ON w.id = r.van_id
        WHERE r.id = $1 AND r.van_id IS NOT NULL
        LIMIT 1`,
      [repId],
    );
    return rows[0]?.wh_number ?? null;
  }

  async previewVoucherNumber(
    transKind: string,
    store: string,
  ): Promise<{ voucherNumber: string }> {
    const rows: Array<{ last_number: string }> = await this.dataSource.query(
      `SELECT last_number FROM voucher_counters WHERE store_number = $1 AND trans_kind = $2`,
      [store, transKind],
    );
    const next = (rows[0] ? Number(rows[0].last_number) : 0) + 1;
    const seq = String(next).padStart(6, '0');
    const prefix =
      VOUCHER_PREFIX[transKind] ?? transKind.slice(0, 3).toUpperCase();
    return { voucherNumber: `${prefix}-${store}${seq}` };
  }

  /**
   * Next serial number for THIS store + kind (a separate sequence per pair),
   * atomically incremented via an upsert on `voucher_counters`.
   * Format: <prefix>-<storeNumber><6-digit serial>.
   */
  private async nextVoucherNumber(
    em: EntityManager,
    transKind: string,
    store: string,
  ): Promise<string> {
    const prefix = VOUCHER_PREFIX[transKind] ?? transKind.slice(0, 3).toUpperCase();
    // Bump the per-(store,kind) counter and skip any number that already exists
    // (e.g. older client-numbered vouchers), so we always return the true
    // next-available number and never collide.
    for (let attempt = 0; attempt < 1000; attempt++) {
      const rows: Array<{ last_number: string }> = await em.query(
        `INSERT INTO voucher_counters (store_number, trans_kind, last_number)
           VALUES ($1, $2, 1)
         ON CONFLICT (store_number, trans_kind)
           DO UPDATE SET last_number = voucher_counters.last_number + 1
         RETURNING last_number`,
        [store, transKind],
      );
      const seq = String(rows[0]?.last_number ?? '1').padStart(6, '0');
      const candidate = `${prefix}-${store}${seq}`;
      const taken = await em
        .getRepository(VoucherHeader)
        .exist({ where: { voucherNumber: candidate } });
      if (!taken) return candidate;
    }
    throw new ConflictException(
      `Could not allocate a free voucher number for ${transKind}/${store}`,
    );
  }

  /**
   * Decide whether this voucher is tax-exempt, and on what authority.
   *
   * Two paths, and they are not the same question:
   *
   *   RETURN / credit  → inherit the referenced sale's frozen snapshot. The
   *                      question is "how was the original taxed", not "is this
   *                      customer exempt today". A certificate that has since
   *                      expired must not turn a refund taxable, and one granted
   *                      since must not make a taxed sale refund untaxed.
   *   everything else  → the customer record, and only inside its validity
   *                      window. An expired certificate is not an exemption, and
   *                      not charging tax on it is the company's liability.
   */
  private async resolveExemption(
    em: EntityManager,
    dto: CreateVoucherDto,
  ): Promise<{
    isTaxExempt: boolean;
    source: 'CUSTOMER' | 'MANUAL' | 'NONE';
    number: string | null;
    reason: string | null;
    type: string | null;
    /**
     * True when the exemption came from a REFERENCED document rather than being
     * applied fresh. It gates the INCLUSIVE price strip: the reference's line
     * prices were already stripped when it was issued, and a return echoes them
     * back, so stripping again would refund 5.202 against a 6.034 sale.
     */
    inherited: boolean;
  }> {
    const none = {
      isTaxExempt: false,
      source: 'NONE' as const,
      number: null,
      reason: null,
      type: null,
      inherited: false,
    };

    if (dto.referenceVoucherNumber) {
      const src = await em.getRepository(VoucherHeader).findOne({
        where: { voucherNumber: dto.referenceVoucherNumber },
      });
      if (src) {
        return src.isTaxExempt
          ? {
              isTaxExempt: true,
              source:
                src.taxExemptionSource === 'NONE' ? 'CUSTOMER' : src.taxExemptionSource,
              number: src.taxExemptionNumber ?? null,
              reason: src.taxExemptionReason ?? null,
              type: src.taxExemptionType ?? null,
              inherited: true,
            }
          : none;
      }
      // Unknown reference → fall through to the customer rather than guess.
    }

    if (!dto.customerNumber) return none;
    const cust = await em
      .getRepository(Customer)
      .findOne({ where: { customerNumber: dto.customerNumber } });
    if (!cust?.isTaxExempt) return none;

    const at = dto.inDate ? new Date(dto.inDate) : new Date();
    const from = cust.taxExemptionValidFrom;
    const to = cust.taxExemptionValidTo;
    if ((from && at < from) || (to && at > to)) return none;

    return {
      isTaxExempt: true,
      source: 'CUSTOMER',
      number: cust.taxExemptionNumber ?? null,
      reason: cust.taxExemptionReason ?? null,
      type: cust.taxExemptionType ?? null,
      inherited: false,
    };
  }

  /**
   * Current posted balance (base pieces) of ONE POOL of an item in a store.
   * `stockUnitCode` is '' for the item's base pieces, or a variant unit's code.
   */
  private async stockBalance(
    em: EntityManager,
    itemNumber: string,
    stockUnitCode: string,
    store: string,
  ): Promise<number> {
    const rows: Array<{ qty: string }> = await em.query(
      `SELECT COALESCE(qty, 0) AS qty FROM item_balance
        WHERE item_number = $1 AND stock_unit_code = $2 AND stock_number = $3`,
      [itemNumber, stockUnitCode, store],
    );
    return rows.length ? Number(rows[0].qty) : 0;
  }

  /**
   * The `item_units` row a line was entered in, or null for the base pool.
   *
   * `itemUnitId` is authoritative. `unitCode` is the legacy path and cannot be
   * trusted as an identity: it is a free-text snapshot and installed APKs post
   * the Arabic *display name* in it. So it is matched most-specific-first —
   * barcode, then the unit's code, then its Arabic name. An item carrying two
   * same-named units makes that last match meaningless, and a guess there would
   * silently move the wrong colour's stock, so it is refused instead.
   */
  private async resolveItemUnit(
    em: EntityManager,
    line: VoucherLineDto,
  ): Promise<ItemUnit | null> {
    if (line.itemUnitId) {
      const iu = await em.getRepository(ItemUnit).findOne({
        where: { id: line.itemUnitId },
        relations: { unit: true, item: true },
      });
      if (!iu) {
        throw new NotFoundException(`Item unit ${line.itemUnitId} not found`);
      }
      if (iu.item?.itemNumber !== line.itemNumber) {
        throw new BadRequestException(
          `Item unit ${line.itemUnitId} belongs to item ${
            iu.item?.itemNumber ?? 'unknown'
          }, not ${line.itemNumber}`,
        );
      }
      return iu;
    }

    const code = line.unitCode?.trim();
    if (!code) return null;
    const item = await em
      .getRepository(ItemCart)
      .findOne({ where: { itemNumber: line.itemNumber } });
    if (!item) return null; // unknown item — the other checks surface it
    const rows = await em.getRepository(ItemUnit).find({
      where: { itemId: item.id },
      relations: { unit: true },
    });

    const byBarcode = rows.find((r) => r.barcode === code);
    if (byBarcode) return byBarcode;
    const byCode = rows.find((r) => r.unit?.code === code);
    if (byCode) return byCode;
    const byName = rows.filter((r) => r.unit?.nameAr === code);
    if (byName.length > 1) {
      throw new BadRequestException(
        `Unit "${code}" is ambiguous on item ${line.itemNumber} — send itemUnitId`,
      );
    }
    // No match is not an error: the line is base pieces (or an old build's
    // free-text label), which is exactly what null means.
    return byName[0] ?? null;
  }

  private resolveStockMovement(
    line: VoucherLineDto,
    qty: number,
    sign: number,
    isTransferVoucher: boolean,
  ): {
    fromStoreNumber: string | null;
    toStoreNumber: string | null;
    storeNumber: string | null;
    signedQty: number;
  } {
    const isTransfer =
      isTransferVoucher || (!!line.fromStoreNumber && !!line.toStoreNumber);
    if (isTransfer) {
      const from = line.fromStoreNumber ?? null;
      const to = line.toStoreNumber ?? null;
      if (!from || !to) {
        throw new BadRequestException(
          'A TRANSFER line requires both fromStoreNumber and toStoreNumber',
        );
      }
      if (from === to) {
        throw new BadRequestException(
          'TRANSFER fromStoreNumber and toStoreNumber must be different stocks',
        );
      }
      return { fromStoreNumber: from, toStoreNumber: to, storeNumber: from, signedQty: 0 };
    }

    const store = line.storeNumber ?? null;
    if (sign < 0) {
      return { fromStoreNumber: store, toStoreNumber: null, storeNumber: store, signedQty: -qty };
    }
    if (sign > 0) {
      return { fromStoreNumber: null, toStoreNumber: store, storeNumber: store, signedQty: qty };
    }
    return { fromStoreNumber: null, toStoreNumber: null, storeNumber: store, signedQty: 0 };
  }

  /** Validate line qty/price inputs before the canonical money engine runs. */
  private validateLines(lines: VoucherLineDto[]): void {
    for (const line of lines) {
      const qty = Number(line.itemQty);
      const unit = Number(line.unitPrice);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new BadRequestException('itemQty must be > 0');
      }
      if (!Number.isFinite(unit) || unit < 0) {
        throw new BadRequestException('unitPrice must be >= 0');
      }
    }
  }

  private async loadTransKind(
    em: EntityManager,
    transKind: string,
  ): Promise<TransactionKind> {
    const tk = await em.getRepository(TransactionKind).findOne({
      where: { transKind },
    });
    if (!tk) {
      throw new BadRequestException(`Unknown trans_kind: ${transKind}`);
    }
    return tk;
  }

  // ---- F10: salesman permission gate ------------------------------------

  /**
   * Throws 403 `APPROVAL_REQUIRED:<TYPE>` when the calling salesman lacks the
   * permission for a gated action. Admin/manager roles (and internal calls
   * with no request context, e.g. jobs or approval execution) pass through.
   * Permissions are read fresh from the DB so edits apply without re-login.
   */
  /**
   * Visa (CARD) payments need the user's `canUseCardPayment` (set per salesman
   * in the dashboard). Admins, managers and internal calls are not gated.
   */
  private async enforceCardPermission(dto: CreateVoucherDto): Promise<void> {
    if (!(dto.payments ?? []).some((p) => p.paymentType === 'CARD')) return;
    const ctx = this.userCtx.get();
    if (!ctx) return;
    if (ctx.role === 'admin' || ctx.role === 'manager') return;
    const user = await this.dataSource.getRepository(User).findOne({
      where: { id: ctx.userId },
    });
    if (!user || user.userType === 'ADMIN') return;
    if (!user.canUseCardPayment) throw new ForbiddenException('CARD_NOT_ALLOWED');
  }

  /**
   * May the return in [dto] be paid back in cash? It is the voucher's salesman
   * who hands the money over, so his switch decides — also when a manager
   * approves the return and re-runs create() under the manager's role. An office
   * user's own return may be cash. Unknown → no: a return is credit unless
   * somebody was allowed to make it cash.
   */
  private async mayReturnCash(dto: CreateVoucherDto): Promise<boolean> {
    const users = this.dataSource.getRepository(User);
    const owner = dto.userCode ? await users.findOne({ where: { userNumber: dto.userCode } }) : null;
    if (owner) return owner.userType === 'ADMIN' || owner.userType === 'MANAGER' || owner.canCashReturn === true;
    const ctx = this.userCtx.get();
    if (!ctx) return false;
    if (ctx.role === 'admin' || ctx.role === 'manager') return true;
    const me = await users.findOne({ where: { id: ctx.userId } });
    return !!me && (me.userType === 'ADMIN' || me.canCashReturn === true);
  }

  /**
   * A cash return may not refund more than is left of the sale it returns:
   * the sale's net total, minus every return already made against it, cash or
   * credit. Null when it fits, or when there is no sale to measure against.
   *
   * @param excludeVoucherNumber leave this return out of "already made" — for a
   *   check run after the return was saved (sync intake).
   */
  async cashReturnOverSale(
    dto: CreateVoucherDto,
    excludeVoucherNumber?: string,
  ): Promise<{ saleNumber: string; remaining: number } | null> {
    const ref = dto.referenceVoucherNumber?.trim();
    if (dto.transKind !== 'RETURN' || !ref) return null;
    const [row] = await this.dataSource.query(
      `SELECT s.net_total::numeric AS sale,
              COALESCE((SELECT SUM(r.net_total) FROM voucher_headers r
                         WHERE r.trans_kind = 'RETURN'
                           AND r.reference_voucher_number = s.voucher_number
                           AND ($2::text IS NULL OR r.voucher_number <> $2)), 0)::numeric AS returned
         FROM voucher_headers s
        WHERE s.voucher_number = $1 AND s.trans_kind = 'SALE'
        LIMIT 1`,
      [ref, excludeVoucherNumber ?? null],
    );
    if (!row) return null;
    const remainingMilli = Math.round(Number(row.sale) * 1000) - Math.round(Number(row.returned) * 1000);
    if (returnPaymentMilli(dto) <= remainingMilli) return null;
    return { saleNumber: ref, remaining: Math.max(0, remainingMilli) / 1000 };
  }

  /**
   * Whether the salesman behind `userCode` may take Visa today. Unknown users
   * count as allowed — there is nobody to hold to the permission.
   */
  async userMayTakeCard(userCode: string | null | undefined): Promise<boolean> {
    if (!userCode) return true;
    const user = await this.dataSource
      .getRepository(User)
      .findOne({ where: { userNumber: userCode } });
    return !user || user.userType === 'ADMIN' || user.canUseCardPayment;
  }

  /**
   * Guard the two zero-value packaging documents.
   *
   * Three separate refusals, each for a different way this could go wrong:
   *
   *  - the feature is off → the document should not exist at all, and an
   *    installed APK that still offers the action must be told, not humoured.
   *  - a line names something that is not a flagged container → the security
   *    case. See the call site.
   *  - a line carries a price → rejected rather than zeroed. Silently zeroing
   *    would let a mispriced document post and look deliberate; the rep's app
   *    sends 0 for these, so a non-zero price means something is wrong upstream.
   */
  private async enforceContainerLines(
    dto: CreateVoucherDto,
    items: ItemCart[],
  ): Promise<void> {
    if (!(await this.settings.containersEnabled())) {
      throw new BadRequestException(
        'CONTAINERS_DISABLED: returnable containers are not switched on for this company',
      );
    }
    const byNumber = new Map(items.map((i) => [i.itemNumber, i]));
    for (const line of dto.transactions) {
      const item = byNumber.get(line.itemNumber);
      if (!item) {
        throw new BadRequestException(`Item ${line.itemNumber} not found`);
      }
      if (!item.isReturnableContainer) {
        throw new BadRequestException(
          `NOT_A_CONTAINER: ${line.itemNumber} is not a returnable container, ` +
            'so it cannot be moved on a container voucher',
        );
      }
      if (Number.parseFloat(line.unitPrice ?? '0') !== 0) {
        throw new BadRequestException(
          `CONTAINER_PRICE_NOT_ZERO: ${line.itemNumber} must move at zero price`,
        );
      }
    }
  }

  private async enforceSalesmanPolicy(dto: CreateVoucherDto): Promise<void> {
    const ctx = this.userCtx.get();
    if (!ctx) return; // internal call (job / approval execution) — trusted
    if (ctx.role === 'admin' || ctx.role === 'manager') return;

    const user = await this.dataSource.getRepository(User).findOne({
      where: { id: ctx.userId },
    });
    if (!user || user.userType === 'ADMIN') return;
    const keys: string[] = user.permissions ?? [];
    const has = (k: string): boolean => keys.includes(k);

    const num = (v: string | number | undefined | null): number => {
      const n = typeof v === 'number' ? v : Number.parseFloat(v ?? '0');
      return Number.isFinite(n) ? n : 0;
    };

    // 1) RETURN vouchers — two-flag gate:
    //    - no `vouchers.return.create` → not allowed to create returns at all.
    //    - has create + `vouchers.return.approval` → must be approved first
    //      (client files an approval request; the manager's approve() re-runs this
    //      create under their own context, bypassing the gate).
    //    - has create, no approval flag → post directly.
    if (dto.transKind === 'RETURN') {
      // Approval-needed takes precedence and itself authorizes the return (it just
      // routes through a manager). Otherwise a direct return needs the create flag.
      if (has(PERM_RETURN_APPROVAL)) {
        throw new ForbiddenException('APPROVAL_REQUIRED:RETURN_VOUCHER');
      }
      if (!has(PERM_RETURN_CREATE)) {
        throw new ForbiddenException('RETURN_NOT_ALLOWED');
      }
    }

    // 1b) Container documents — one flag, no approval step.
    //
    // Deliberately NOT folded into the RETURN gate above. Taking three empty
    // buckets back is not a credit to anybody and carries no value, so routing
    // it through a manager would make reps stop recording it, and an unrecorded
    // empty is worse than no feature at all. What keeps the flag safe is
    // enforceContainerLines(), not an approval: a container document may name
    // nothing but flagged containers, at zero price.
    if (CONTAINER_KINDS.has(dto.transKind)) {
      if (!user.canHandleContainers && !has(PERM_CONTAINER_MOVE)) {
        throw new ForbiddenException('CONTAINERS_NOT_ALLOWED');
      }
    }

    // 2) Discounts — DELIBERATELY UNGATED (owner decision).
    //
    // Discounts used to require `vouchers.discount.direct`, otherwise the save
    // was rejected with APPROVAL_REQUIRED:VOUCHER_DISCOUNT / DISCOUNT_NOT_ALLOWED
    // and an optional `vouchers.discount.max:<n>` capped the percentage. Every
    // salesman may now discount freely, at any amount, with no approval step, so
    // the discount always survives to the voucher and therefore to the ERP
    // export (erp-outbox sends the resolved per-line `discountValue`).
    //
    // The permission keys still exist in the catalog and are still advertised to
    // the app (see AuthService), because installed builds read them to decide
    // whether to even SHOW the discount inputs — removing the server check alone
    // would leave older APKs hiding the field.

    // 3) Price overrides on SALE lines: flag only when the line UNDERCUTS
    // every legitimate price for the item (catalog, item-units, active price
    // rules, the customer's assigned price list, and per-customer contract
    // prices). Selling above catalog is allowed — it doesn't hurt the owner.
    if (dto.transKind === 'SALE' && !has(PERM_PRICE_OVERRIDE)) {
      for (const line of dto.transactions) {
        const lp = num(line.unitPrice);
        if (lp <= 0) continue;
        const rows: Array<{ p: number | string | null }> = await this.dataSource.query(
          `SELECT ic.price::float8 / 1000 AS p
             FROM item_cart ic WHERE ic.item_number = $1
           UNION ALL
           SELECT iu.sale_price::float8
             FROM item_units iu
             JOIN item_cart ic2 ON ic2.id = iu.item_id
            WHERE ic2.item_number = $1
           UNION ALL
           SELECT CASE
                    WHEN pr.fixed_price IS NOT NULL THEN pr.fixed_price::float8 / 1000
                    ELSE ic3.price::float8 / 1000 * (1 - pr.discount_pct / 100.0)
                  END
             FROM price_rules pr
             JOIN item_cart ic3 ON ic3.id = pr.product_id
            WHERE ic3.item_number = $1
              AND (pr.valid_from IS NULL OR pr.valid_from <= CURRENT_DATE)
              AND (pr.valid_to   IS NULL OR pr.valid_to   >= CURRENT_DATE)
           UNION ALL
           -- The customer's assigned price list (its contracted item price is a
           -- legitimate floor — not a manual override).
           SELECT pli.unit_price::float8 / 1000
             FROM customers c
             JOIN price_list_items pli ON pli.price_list_id = c.price_list_id
             JOIN item_cart ic4 ON ic4.id = pli.item_id
            WHERE c.customer_number = $2 AND ic4.item_number = $1
           UNION ALL
           -- Per-customer contract price (customer_prices mirror + local overrides).
           SELECT cp.unit_price::float8 / 1000
             FROM customers c2
             JOIN customer_prices cp ON cp.customer_id = c2.id
             JOIN item_cart ic5 ON ic5.id = cp.item_id
            WHERE c2.customer_number = $2 AND ic5.item_number = $1
              AND cp.deleted_at IS NULL`,
          [line.itemNumber, dto.customerNumber ?? null],
        );
        const candidates = rows
          .map((r) => Number(r.p))
          .filter((n) => Number.isFinite(n) && n > 0);
        if (candidates.length === 0) continue; // unknown item → other checks decide
        const floor = Math.min(...candidates);
        if (lp < floor - 0.0005) {
          throw new ForbiddenException('APPROVAL_REQUIRED:PRICE_OVERRIDE');
        }
      }
    }
  }
}
