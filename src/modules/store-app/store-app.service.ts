import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';

import { Customer } from '../customers/entities/customer.entity';
import { CustomersService } from '../customers/customers.service';
import { ErpIdMap } from '../erp-sync/entities/erp-id-map.entity';
import { ItemCart } from '../items/entities/item-cart.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Rep } from '../reps/entities/rep.entity';
import { SettingsService } from '../settings/settings.service';
import { ItemUnit } from '../units/entities/item-unit.entity';
import { User } from '../users/entities/user.entity';
import { VoucherHeader } from '../vouchers/entities/voucher-header.entity';
import { VouchersService } from '../vouchers/vouchers.service';
import { CreateVoucherDto } from '../vouchers/dto/create-voucher.dto';
import { StoreOrder } from './entities/store-order.entity';
import { StoreClient } from './store-client';
import { StoreAppCustomer } from './entities/store-app-customer.entity';
import { isWalkInNumber, StoreAppCustomersService } from './store-app-customers.service';
import {
  ResolvedSku,
  STORE_ORDER_STATUS_SQL,
  StoreOrderLineIn,
  StoreOrderStatus,
  storeDiscountFor,
  storeOrderStatus,
  storePriceFor,
  toStoreLines,
  toVoucherLine,
  isFreeVoucherLine,
} from './store-order-mapping';

/** A salesman as the store app shows him. */
export interface StoreSalesman {
  code: string;
  name: string;
  nameEn: string | null;
  phone: string | null;
}

/**
 * A delivery point, kept only whole and on the map: one coordinate without the
 * other, or the 0,0 an unset GPS reports, would send the salesman nowhere.
 */
export function deliveryPoint(lat?: number | null, lng?: number | null): { deliveryLatitude: string | null; deliveryLongitude: string | null } {
  const ok =
    typeof lat === 'number' && typeof lng === 'number' &&
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  return ok ? { deliveryLatitude: lat.toFixed(7), deliveryLongitude: lng.toFixed(7) } : { deliveryLatitude: null, deliveryLongitude: null };
}

export interface CreateStoreOrderInput {
  storeOrderId: string;
  storeOrderNumber: string;
  /** A linked customer… */
  customerNumber?: string;
  /** …or an app customer VanFlow does not know yet (§10). */
  storeUserId?: string;
  /**
   * The salesman the customer picked for THIS order (§11, when the store lets
   * customers choose per order). Overrides the customer's own salesman for
   * this order only — the customer is not moved.
   */
  salesmanCode?: string;
  /** Who an app customer is, so their first order can create the row (§11). */
  appCustomer?: { name: string; phone: string; address?: string; city?: string; latitude?: number; longitude?: number };
  note?: string | null;
  address?: string | null;
  /** The phone's position on the confirmation screen (§12). Both or neither. */
  deliveryLatitude?: number;
  deliveryLongitude?: number;
  total?: number;
  lines: StoreOrderLineIn[];
}

export interface StoreOrderListQuery {
  status?: StoreOrderStatus;
  repId?: string;
  soldBy?: string;
  pay?: string;
  q?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/**
 * The customers' store app, seen from VanFlow (docs/SPEC-store-app.md):
 *
 * - the office switches a customer on for the app (activate / deactivate);
 * - the app lists the salesmen and the customer picks his own — the same
 *   reassignment the office does, so both vans and the ERP follow;
 * - the customer's orders arrive as draft ORDER vouchers for that salesman,
 *   with the store's prices, and his phone and the office are told;
 * - the store reads each order's status back from here.
 */
@Injectable()
export class StoreAppService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StoreAppService.name);
  private sweep?: ReturnType<typeof setInterval>;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(StoreOrder) private readonly orders: Repository<StoreOrder>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    private readonly customersService: CustomersService,
    private readonly vouchers: VouchersService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly store: StoreClient,
    private readonly events: EventEmitter2,
    private readonly appCustomers: StoreAppCustomersService,
  ) {}

  // ── Feature switch ────────────────────────────────────────────────────────

  /** Dashboard routes answer only while the store app is switched on. */
  async requireEnabled(): Promise<void> {
    if (!(await this.settings.storeAppEnabled())) {
      throw new ForbiddenException({ code: 'FEATURE_DISABLED', message: 'The store app is switched off.' });
    }
  }

  // ── Salesmen ──────────────────────────────────────────────────────────────

  /**
   * Who a customer may pick: active, not frozen, a selling rep (not delivery
   * only), with a code — the code is how the ERP and the store name him — and
   * a login, because an order has to belong to someone who can open it.
   */
  async salesmen(): Promise<StoreSalesman[]> {
    const rows = await this.reps.find({
      where: { isActive: true, isFrozen: false, kind: In(['SALES', 'BOTH']), code: Not(IsNull()), userId: Not(IsNull()) },
      order: { nameAr: 'ASC' },
    });
    return rows.filter((r) => !!r.code?.trim()).map(toSalesman);
  }

  private async salesmanByCode(code: string): Promise<Rep> {
    const rep = await this.reps.findOne({ where: { code: code.trim() } });
    if (!rep || !rep.isActive || rep.isFrozen || rep.kind === 'DELIVERY' || !rep.userId) {
      throw new NotFoundException({ code: 'SALESMAN_NOT_FOUND', message: `No salesman ${code} can take customers.` });
    }
    return rep;
  }

  // ── Customers ─────────────────────────────────────────────────────────────

  private async activeCustomer(customerNumber: string): Promise<Customer> {
    const c = await this.customers.findOne({ where: { customerNumber } });
    if (!c || !c.storeAppActivatedAt) {
      throw new NotFoundException({ code: 'CUSTOMER_NOT_ON_APP', message: `Customer ${customerNumber} is not on the store app.` });
    }
    return c;
  }

  /** What the app shows on the customer's "my salesman" screen. */
  async customerInfo(customerNumber: string): Promise<{
    customerNumber: string;
    name: string;
    salesman: StoreSalesman | null;
  }> {
    const c = await this.activeCustomer(customerNumber);
    const rep = c.repId ? await this.reps.findOne({ where: { id: c.repId } }) : null;
    return { customerNumber: c.customerNumber, name: c.nameAr || c.customerName, salesman: rep?.code ? toSalesman(rep) : null };
  }

  /** The customer picked his salesman in the app: the office's reassignment, so both vans and the ERP follow. */
  async setCustomerSalesman(customerNumber: string, code: string): Promise<{ salesman: StoreSalesman }> {
    const c = await this.activeCustomer(customerNumber);
    const rep = await this.salesmanByCode(code);
    if (c.repId !== rep.id) {
      await this.customersService.reassign(c.id, rep.id);
      await this.notifications.notifyUser(rep.userId!, {
        kind: 'store-app.customer-picked',
        titleAr: 'عميل اختارك مندوباً له',
        titleEn: 'A customer chose you as their salesman',
        bodyAr: `${c.nameAr || c.customerName} · ${c.customerNumber} (من تطبيق المتجر)`,
        bodyEn: `${c.nameEn || c.customerName} · ${c.customerNumber} (from the store app)`,
        refType: 'customer',
        refId: c.id,
      });
    }
    return { salesman: toSalesman(rep) };
  }

  /**
   * Switch a customer on for the store app: the store creates (or updates) the
   * app account on the same ERP customer — never a new WEB- one — and VanFlow
   * remembers it. Returns the password the store generated, once.
   */
  async activate(customerId: string, input: { phone: string; password?: string }): Promise<{
    activatedAt: Date;
    phone: string;
    temporaryPassword: string | null;
    created: boolean;
  }> {
    await this.requireEnabled();
    const c = await this.customers.findOne({ where: { id: customerId } });
    if (!c) throw new NotFoundException('Customer not found');
    const phone = input.phone.trim();
    if (!phone) throw new BadRequestException({ code: 'PHONE_REQUIRED', message: 'The app account needs a phone number.' });
    const map = await this.dataSource
      .getRepository(ErpIdMap)
      .findOne({ where: { entity: 'customer', localId: c.customerNumber } });
    const rep = c.repId ? await this.reps.findOne({ where: { id: c.repId } }) : null;
    const res = await this.store.activate({
      customerNumber: c.customerNumber,
      erpCustomerId: map?.erpId ?? null,
      erpCustomerCode: map?.erpCode ?? c.customerNumber,
      name: c.nameAr || c.customerName,
      phone,
      password: input.password?.trim() || undefined,
      salesman: rep?.code ? { code: rep.code, name: rep.nameAr, phone: rep.phone ?? null } : null,
    });
    const activatedAt = c.storeAppActivatedAt ?? new Date();
    await this.customers.update({ id: c.id }, { storeAppActivatedAt: activatedAt, storeAppPhone: phone });
    return { activatedAt, phone, temporaryPassword: res.temporaryPassword ?? null, created: res.created };
  }

  async deactivate(customerId: string): Promise<{ ok: true }> {
    await this.requireEnabled();
    const c = await this.customers.findOne({ where: { id: customerId } });
    if (!c) throw new NotFoundException('Customer not found');
    await this.store.deactivate(c.customerNumber);
    await this.customers.update({ id: c.id }, { storeAppActivatedAt: null });
    return { ok: true };
  }

  // ── Orders from the store ────────────────────────────────────────────────

  /**
   * A store order becomes a draft ORDER voucher owned by the customer's
   * salesman. Idempotent on the store's order id: a retried forward returns
   * the order it already made.
   */
  async createOrder(input: CreateStoreOrderInput): Promise<{ storeOrderId: string; voucherNumber: string | null; status: StoreOrderStatus }> {
    const existing = await this.orders.findOne({ where: { storeOrderId: input.storeOrderId } });
    if (existing) return this.statusOf(existing);

    // A linked customer, or an app customer: under their salesman's "عميل المتجر"
    // until he creates them as a customer (§10–§11). The salesman picked for this
    // order, when the store lets customers choose, wins over the customer's own.
    const chosen = input.salesmanCode?.trim() ? await this.appCustomers.salesmanByCode(input.salesmanCode) : null;
    let c: Customer;
    let rep: Rep | null;
    let app: StoreAppCustomer | null = null;
    if (input.customerNumber) {
      c = await this.activeCustomer(input.customerNumber);
      rep = chosen ?? (c.repId ? await this.reps.findOne({ where: { id: c.repId } }) : null);
    } else if (input.storeUserId) {
      app = await this.appCustomers.byStoreUser(input.storeUserId);
      if (!app && chosen && input.appCustomer?.name && input.appCustomer.phone) {
        // First order with a salesman picked at checkout: the order itself introduces them.
        await this.appCustomers.upsert(input.storeUserId, { ...input.appCustomer, salesmanCode: chosen.code! });
        app = await this.appCustomers.byStoreUser(input.storeUserId);
      }
      if (!app) {
        throw new NotFoundException({ code: 'APP_CUSTOMER_UNKNOWN', message: 'The customer has not picked a salesman yet.' });
      }
      const real = app.customerId ? await this.customers.findOne({ where: { id: app.customerId } }) : null;
      const repId = chosen?.id ?? real?.repId ?? app.repId ?? null;
      rep = chosen ?? (repId ? await this.reps.findOne({ where: { id: repId } }) : null);
      if (real) {
        c = real;
        app = null;
      } else {
        if (!rep) {
          throw new ConflictException({ code: 'NO_SALESMAN', message: 'The customer has no salesman yet — pick one in the app first.' });
        }
        c = await this.appCustomers.walkInCustomer(rep);
      }
    } else {
      throw new BadRequestException({ code: 'NO_CUSTOMER', message: 'An order needs customerNumber or storeUserId.' });
    }
    if (!rep?.userId) {
      throw new ConflictException({ code: 'NO_SALESMAN', message: 'The customer has no salesman yet — pick one in the app first.' });
    }
    const owner = await this.dataSource.getRepository(User).findOne({ where: { id: rep.userId } });
    if (!owner) throw new ConflictException({ code: 'NO_SALESMAN', message: 'The salesman has no login.' });
    if (!input.lines.length) throw new BadRequestException({ code: 'EMPTY_ORDER', message: 'The order has no lines.' });

    // Every line draws on the salesman's van, like the orders he takes himself:
    // posting it reserves the stock there, and the voucher is numbered by it.
    const van: Array<{ wh_number: string }> = await this.dataSource.query(
      `SELECT w.wh_number FROM warehouses w WHERE w.id = $1 LIMIT 1`,
      [rep.vanId ?? null],
    );
    const storeNumber = van[0]?.wh_number ?? rep.code ?? undefined;
    // Whose offers price it (§8): 'vanflow' drops the store's discounts and lets
    // VanFlow's offers price the lines; 'both' keeps them and adds VanFlow's.
    const mode = await this.settings.storeOffersMode();
    const lines = [];
    for (const l of input.lines) {
      const line = toVoucherLine(l, await this.resolveSku(l));
      if (mode === 'vanflow') line.discountValue = '0.000';
      lines.push({ ...line, storeNumber });
    }

    const note = [
      `طلب تطبيق المتجر رقم ${input.storeOrderNumber}`,
      app ? `عميل التطبيق: ${app.name} · ${app.phone}` : null,
      input.note?.trim(),
      input.address?.trim(),
    ]
      .filter(Boolean)
      .join(' — ')
      .slice(0, 2000);

    const dto: CreateVoucherDto = {
      transKind: 'ORDER',
      userCode: owner.userNumber,
      customerNumber: c.customerNumber,
      notes: note,
      isPosted: false,
      transactions: lines,
    };
    const voucher = await this.vouchers.create(dto, { fromStore: true, storeOffers: mode !== 'store' });

    const row = await this.orders.save(
      this.orders.create({
        storeOrderId: input.storeOrderId,
        storeOrderNumber: input.storeOrderNumber,
        customerNumber: c.customerNumber,
        appCustomerId: app?.id ?? null,
        repId: rep.id,
        voucherId: voucher.id,
        voucherNumber: voucher.voucherNumber,
        total: (Number(input.total) || 0).toFixed(3),
        customerNote: input.note?.trim() || null,
        address: input.address?.trim() || null,
        ...deliveryPoint(input.deliveryLatitude, input.deliveryLongitude),
        lines: input.lines,
      }),
    );

    const who = app ? `عميل التطبيق – ${app.name}` : c.nameAr || c.customerName;
    const notice = {
      kind: 'store-order.created',
      titleAr: 'طلب جديد من تطبيق المتجر',
      titleEn: 'New order from the store app',
      bodyAr: `${who} · طلب ${input.storeOrderNumber}`,
      bodyEn: `${app ? `App customer – ${app.name}` : c.nameEn || c.customerName} · order ${input.storeOrderNumber}`,
      refType: 'store-order',
      refId: row.id,
    };
    await this.notifications.notifyUser(rep.userId, notice).catch((e) => this.logger.warn(`notify rep: ${String(e)}`));
    await this.notifications.notifyManagers(notice, rep.userId).catch((e) => this.logger.warn(`notify managers: ${String(e)}`));
    // VanFlow's offers re-priced it: the customer's app shows VanFlow's lines.
    if (mode !== 'store') await this.queuePush(row.id, 'offers');
    // Keeps ordering without an account: suggest creating them (§11), once.
    if (app) await this.appCustomers.suggestIfWorth(app.id).catch((e) => this.logger.warn(`suggest: ${String(e)}`));
    this.events.emit('store-order.created', {
      id: row.id,
      repId: rep.id,
      repName: rep.nameAr,
      customerName: who,
      storeOrderNumber: input.storeOrderNumber,
      voucherNumber: voucher.voucherNumber,
    });
    return { storeOrderId: row.storeOrderId, voucherNumber: voucher.voucherNumber, status: 'RECEIVED' };
  }

  /** The store line's ERP SKU → VanFlow item, and its unit row when it is not the base SKU. */
  private async resolveSku(l: StoreOrderLineIn): Promise<ResolvedSku> {
    const idmap = this.dataSource.getRepository(ErpIdMap);
    const map =
      (await idmap.findOne({ where: { entity: 'item', erpId: String(l.erpSkuId) } })) ??
      (l.skuCode ? await idmap.findOne({ where: { entity: 'item', erpCode: l.skuCode } }) : null);
    const itemNumber = map?.localId ?? null;
    const item = itemNumber
      ? await this.dataSource.getRepository(ItemCart).findOne({ where: { itemNumber } })
      : null;
    if (!item) {
      throw new BadRequestException({
        code: 'UNKNOWN_ITEM',
        message: `Item ${l.skuCode || l.erpSkuId} (${l.name}) is not in VanFlow yet.`,
        skuCode: l.skuCode,
      });
    }
    const resolved: ResolvedSku = { itemNumber: item.itemNumber, itemName: item.name };
    // The base SKU's code IS the item number; any other SKU of the product is one of its units.
    if (l.skuCode && l.skuCode !== item.itemNumber) {
      const iu = await this.dataSource
        .getRepository(ItemUnit)
        .findOne({ where: { itemId: item.id, erpSkuCode: l.skuCode }, relations: { unit: true } });
      if (iu) {
        resolved.itemUnitId = iu.id;
        resolved.unitCode = iu.unit?.code ?? null;
        resolved.unitName = iu.unit?.nameAr ?? null;
        resolved.unitBaseQty = iu.qty;
      }
    }
    return resolved;
  }

  private async statusOf(o: StoreOrder): Promise<{ storeOrderId: string; voucherNumber: string | null; status: StoreOrderStatus }> {
    const v = o.voucherId
      ? await this.dataSource.getRepository(VoucherHeader).findOne({ where: { id: o.voucherId }, withDeleted: true })
      : null;
    return { storeOrderId: o.storeOrderId, voucherNumber: o.voucherNumber ?? null, status: storeOrderStatus({ cancelledAt: o.cancelledAt, saleVoucherNumber: o.saleVoucherNumber, voucher: v }) };
  }

  /** Statuses of many store orders at once (the store polls its open ones). */
  async statuses(storeOrderIds: string[]): Promise<{
    items: Array<{ storeOrderId: string; voucherNumber: string | null; status: StoreOrderStatus; reason: string | null; salesman: StoreSalesman | null }>;
  }> {
    const ids = [...new Set(storeOrderIds.map((s) => s.trim()).filter(Boolean))].slice(0, 200);
    if (!ids.length) return { items: [] };
    const rows: Array<{ store_order_id: string; voucher_number: string | null; status: StoreOrderStatus; cancel_reason: string | null; rep_id: string | null }> =
      await this.dataSource.query(
        `SELECT so.store_order_id, so.voucher_number, so.cancel_reason, so.rep_id, ${STORE_ORDER_STATUS_SQL} AS status
           FROM store_orders so
           LEFT JOIN voucher_headers vh ON vh.id = so.voucher_id
          WHERE so.store_order_id = ANY($1)`,
        [ids],
      );
    const repIds = [...new Set(rows.map((r) => r.rep_id).filter((x): x is string => !!x))];
    const reps = repIds.length ? await this.reps.find({ where: { id: In(repIds) } }) : [];
    const byId = new Map(reps.map((r) => [r.id, r]));
    return {
      items: rows.map((r) => {
        const rep = r.rep_id ? byId.get(r.rep_id) : undefined;
        return {
          storeOrderId: r.store_order_id,
          voucherNumber: r.voucher_number,
          status: r.status,
          reason: r.cancel_reason,
          salesman: rep?.code ? toSalesman(rep) : null,
        };
      }),
    };
  }

  /**
   * Cancel a store order while nobody has confirmed it — by the customer from
   * the app, or by the office. Its draft voucher is deleted so it does not
   * linger in Operations. A confirmed order is a posted voucher with stock
   * reserved on the van; it is cancelled in Operations, not from here.
   */
  /**
   * Cancel a store order. The customer may only cancel one the salesman has not confirmed;
   * the store's office (`force`) may also cancel a confirmed one — its hold on the van is
   * released, and `erpSalesOrder` names the ERP sales order to cancel by hand if it was
   * already sent there. A delivered order is never cancelled.
   */
  async cancel(
    storeOrderId: string,
    by: 'customer' | string,
    reason?: string | null,
    force = false,
  ): Promise<{ status: StoreOrderStatus; erpSalesOrder?: string | null }> {
    const o = await this.orders.findOne({ where: { storeOrderId } });
    if (!o) throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    const now = await this.statusOf(o);
    if (now.status === 'CANCELLED') return { status: 'CANCELLED' };
    if (now.status === 'DELIVERED') {
      throw new ConflictException({
        code: 'ORDER_ALREADY_DELIVERED',
        message: 'This order was already delivered and invoiced; it cannot be cancelled.',
        status: now.status,
      });
    }
    if (now.status !== 'RECEIVED' && !force) {
      throw new ConflictException({
        code: 'ORDER_ALREADY_CONFIRMED',
        message: 'The salesman already confirmed this order; ask him to cancel it.',
        status: now.status,
      });
    }
    let erpSalesOrder: string | null = null;
    if (o.voucherId && now.status === 'CONFIRMED') {
      const { erpSent } = await this.vouchers.cancelPostedOrder(o.voucherId);
      if (erpSent) erpSalesOrder = o.voucherNumber ?? null;
    } else if (o.voucherId) {
      await this.vouchers.remove(o.voucherId);
    }
    await this.orders.update({ id: o.id }, { cancelledAt: new Date(), cancelledBy: by, cancelReason: reason?.trim() || null });
    this.events.emit('store-order.changed', { id: o.id, repId: o.repId ?? null, status: 'CANCELLED' });
    if (erpSalesOrder) this.logger.warn(`store order ${o.storeOrderNumber} cancelled by the store after the ERP got sales order ${erpSalesOrder}: cancel it in the ERP`);
    return { status: 'CANCELLED', erpSalesOrder };
  }

  // ── Dashboard ─────────────────────────────────────────────────────────────

  /** Orders still waiting for their salesman (RECEIVED / CONFIRMED), oldest first — the "deliver it first" rule. */
  async openOrders(visibleRepIds: string[] | null): Promise<Array<{
    id: string; storeOrderNumber: string; customerId: string | null; customerNumber: string | null; status: StoreOrderStatus;
  }>> {
    await this.requireEnabled();
    const rows: Array<{ id: string; store_order_number: string; customer_id: string | null; customer_number: string | null; status: StoreOrderStatus }> =
      await this.dataSource.query(
        `SELECT * FROM (
           SELECT so.id, so.store_order_number, c.id AS customer_id, so.customer_number, so.created_at,
                  ${STORE_ORDER_STATUS_SQL} AS status
             FROM store_orders so
             LEFT JOIN voucher_headers vh ON vh.id = so.voucher_id
             LEFT JOIN customers c ON c.customer_number = so.customer_number
            WHERE so.cancelled_at IS NULL AND so.sale_voucher_number IS NULL
              ${visibleRepIds ? 'AND so.rep_id = ANY($1)' : ''}
         ) x WHERE x.status IN ('RECEIVED', 'CONFIRMED') ORDER BY x.created_at LIMIT 500`,
        visibleRepIds ? [visibleRepIds] : [],
      );
    return rows.map((r) => ({
      id: r.id,
      storeOrderNumber: r.store_order_number,
      customerId: r.customer_id,
      customerNumber: r.customer_number,
      status: r.status,
    }));
  }

  async list(query: StoreOrderListQuery, visibleRepIds: string[] | null): Promise<{
    items: Array<Record<string, unknown>>;
    total: number;
    counts: Record<StoreOrderStatus, number>;
    sums: { storeTotal: string; current: string; delivered: string; cash: string; credit: string };
  }> {
    await this.requireEnabled();
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('$?', `$${params.length}`));
    };
    if (visibleRepIds) add('so.rep_id = ANY($?)', visibleRepIds);
    if (query.repId) add('so.rep_id = $?', query.repId);
    if (query.from) add('so.created_at >= $?::date', query.from);
    if (query.to) add(`so.created_at < ($?::date + interval '1 day')`, query.to);
    // Who delivered it — the salesman who made the SALE — and how it was paid.
    if (query.soldBy) add('sr.code = $?', query.soldBy);
    if (query.pay) add('EXISTS (SELECT 1 FROM payments pm WHERE pm.voucher_number = sv.voucher_number AND pm.payment_type = $?)', query.pay);
    if (query.q?.trim()) {
      params.push(`%${query.q.trim()}%`);
      const p = `$${params.length}`;
      where.push(
        `(so.store_order_number ILIKE ${p} OR so.customer_number ILIKE ${p} OR c.customer_name ILIKE ${p} OR c.name_ar ILIKE ${p} OR so.voucher_number ILIKE ${p})`,
      );
    }
    const base = `FROM store_orders so
      LEFT JOIN voucher_headers vh ON vh.id = so.voucher_id
      LEFT JOIN customers c ON c.customer_number = so.customer_number
      LEFT JOIN store_app_customers sac ON sac.id = so.app_customer_id
      LEFT JOIN reps r ON r.id = so.rep_id
      LEFT JOIN voucher_headers sv ON sv.voucher_number = so.sale_voucher_number AND sv.trans_kind = 'SALE'
      LEFT JOIN users su ON su.user_number = sv.user_code
      LEFT JOIN reps sr ON sr.user_id = su.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;

    const countRows: Array<{ status: StoreOrderStatus; n: string }> = await this.dataSource.query(
      `SELECT ${STORE_ORDER_STATUS_SQL} AS status, count(*) AS n ${base} GROUP BY 1`,
      params,
    );
    const counts: Record<StoreOrderStatus, number> = { RECEIVED: 0, CONFIRMED: 0, DELIVERED: 0, CANCELLED: 0 };
    for (const r of countRows) counts[r.status] = Number(r.n);

    const statusFilter = query.status ? `WHERE x.status = $${params.length + 1}` : '';
    const listParams = query.status ? [...params, query.status] : [...params];
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const items: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT * FROM (
         SELECT so.id, so.store_order_id AS "storeOrderId", so.store_order_number AS "storeOrderNumber",
                so.customer_number AS "customerNumber",
                COALESCE('عميل التطبيق – ' || sac.name, c.name_ar, c.customer_name) AS "customerName",
                so.app_customer_id AS "appCustomerId",
                c.id AS "customerId", so.rep_id AS "repId", r.name_ar AS "repName", r.code AS "repCode",
                so.voucher_id AS "voucherId", so.voucher_number AS "voucherNumber", so.total,
                vh.net_total AS "voucherTotal", so.customer_note AS "customerNote", so.address,
                so.delivery_latitude::float8 AS "deliveryLatitude", so.delivery_longitude::float8 AS "deliveryLongitude",
                jsonb_array_length(so.lines) AS "lineCount", so.cancel_reason AS "cancelReason",
                so.cancelled_by AS "cancelledBy", so.cancelled_at AS "cancelledAt", so.created_at AS "createdAt",
                so.edit_count AS "editCount", so.push_pending AS "pushPending",
                -- Who delivered it: the salesman who made the SALE (he may not be the one it was sent to).
                so.sale_voucher_number AS "saleVoucherNumber", sv.id AS "saleId", sv.net_total AS "saleTotal",
                sv.in_date AS "soldAt", COALESCE(sr.name_ar, su.name) AS "soldByName", sr.code AS "soldByCode",
                (SELECT string_agg(DISTINCT pm.payment_type, ',') FROM payments pm WHERE pm.voucher_number = sv.voucher_number) AS "salePayment",
                ${STORE_ORDER_STATUS_SQL} AS status
           ${base}
       ) x ${statusFilter}
       ORDER BY x."createdAt" DESC
       LIMIT ${limit} OFFSET ${offset}`,
      listParams,
    );
    const total = query.status ? counts[query.status] : Object.values(counts).reduce((a, b) => a + b, 0);
    // The totals strip: every matching order, not just this page.
    const sumRows: Array<Record<string, string | null>> = await this.dataSource.query(
      `SELECT COALESCE(sum(x.total), 0) AS "storeTotal", COALESCE(sum(x.current), 0) AS current,
              COALESCE(sum(x.sale_total) FILTER (WHERE x.status = 'DELIVERED'), 0) AS delivered,
              COALESCE(sum(x.cash), 0) AS cash, COALESCE(sum(x.credit), 0) AS credit
         FROM (
           SELECT so.total, COALESCE(sv.net_total, vh.net_total, so.total) AS current, sv.net_total AS sale_total,
                  (SELECT sum(pm.amount) FROM payments pm WHERE pm.voucher_number = sv.voucher_number AND pm.payment_type = 'CASH') AS cash,
                  (SELECT sum(pm.amount) FROM payments pm WHERE pm.voucher_number = sv.voucher_number AND pm.payment_type = 'CREDIT') AS credit,
                  ${STORE_ORDER_STATUS_SQL} AS status
             ${base}
         ) x ${statusFilter}`,
      listParams,
    );
    const r0 = sumRows[0] ?? {};
    const m = (v: string | null | undefined) => (Number(v) || 0).toFixed(3);
    return { items, total, counts, sums: { storeTotal: m(r0.storeTotal), current: m(r0.current), delivered: m(r0.delivered), cash: m(r0.cash), credit: m(r0.credit) } };
  }

  /** One store order with its lines and the customer's contact, for the salesman's phone and the dashboard. */
  async detail(id: string, visibleRepIds: string[] | null) {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o || (visibleRepIds && (!o.repId || !visibleRepIds.includes(o.repId)))) {
      throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    }
    const v = o.voucherId
      ? await this.dataSource
          .getRepository(VoucherHeader)
          .findOne({ where: { id: o.voucherId }, relations: { transactions: true }, withDeleted: true })
      : null;
    const c = await this.customers.findOne({ where: { customerNumber: o.customerNumber } });
    const appCustomer = o.appCustomerId
      ? await this.dataSource.getRepository(StoreAppCustomer).findOne({ where: { id: o.appCustomerId } })
      : null;
    const rep = o.repId ? await this.reps.findOne({ where: { id: o.repId } }) : null;
    const sale = v
      ? await this.dataSource
          .getRepository(VoucherHeader)
          .findOne({ where: { referenceVoucherNumber: v.voucherNumber, transKind: 'SALE' } })
      : null;
    return {
      id: o.id,
      storeOrderId: o.storeOrderId,
      storeOrderNumber: o.storeOrderNumber,
      status: storeOrderStatus({ cancelledAt: o.cancelledAt, saleVoucherNumber: o.saleVoucherNumber, voucher: v }),
      createdAt: o.createdAt,
      // No account (an app customer, a walk-in): cash at the door only (§11).
      cashOnly: !!o.appCustomerId || isWalkInNumber(o.customerNumber),
      // Not created as a customer yet: who they are comes from the app (§10).
      appCustomer: appCustomer
        ? {
            id: appCustomer.id,
            name: appCustomer.name,
            phone: appCustomer.phone,
            address: appCustomer.address,
            city: appCustomer.city,
            latitude: appCustomer.latitude,
            longitude: appCustomer.longitude,
            converted: !!appCustomer.convertedAt,
          }
        : null,
      customer: appCustomer
        ? {
            id: c?.id ?? null,
            customerNumber: o.customerNumber,
            name: `عميل التطبيق – ${appCustomer.name}`,
            phone: appCustomer.phone,
            latitude: appCustomer.latitude,
            longitude: appCustomer.longitude,
            phoneOnFile: null,
            appPhone: appCustomer.phone,
            address: appCustomer.address,
            city: appCustomer.city,
            area: null,
            customerType: null,
            creditLimit: null,
            balance: null,
            creditHold: false,
            paymentTerms: null,
          }
        : c
        ? {
            id: c.id,
            customerNumber: c.customerNumber,
            name: c.nameAr || c.customerName,
            phone: c.storeAppPhone || c.phone || null,
            latitude: c.latitude ?? null,
            longitude: c.longitude ?? null,
            // What the salesman needs before he goes: where, who, and how they pay.
            phoneOnFile: c.phone ?? null,
            appPhone: c.storeAppPhone ?? null,
            address: c.addressAr ?? null,
            city: c.city ?? null,
            area: await this.areaName(c.areaId ?? null),
            customerType: c.customerType ?? null,
            creditLimit: c.creditLimit ?? null,
            balance: (Number(c.totalDebt || 0) - Number(c.totalCredit || 0)).toFixed(3),
            creditHold: c.creditHold === true,
            paymentTerms: c.paymentTerms ?? null,
          }
        : { id: null, customerNumber: o.customerNumber, name: o.customerNumber, phone: null, latitude: null, longitude: null },
      salesman: rep?.code ? toSalesman(rep) : null,
      voucherId: o.voucherId ?? null,
      voucherNumber: o.voucherNumber ?? null,
      saleVoucherNumber: o.saleVoucherNumber ?? sale?.voucherNumber ?? null,
      // §8: the salesman may change the lines until he confirms; the phone opens
      // it in the cart and prices it by the manager's offers choice.
      editable: storeOrderStatus({ cancelledAt: o.cancelledAt, saleVoucherNumber: o.saleVoucherNumber, voucher: v }) === 'RECEIVED',
      offersMode: await this.settings.storeOffersMode(),
      editedAt: o.editedAt ?? null,
      editCount: o.editCount ?? 0,
      storeUpdate: { pending: o.pushPending, reason: o.pushReason ?? null, error: o.pushError ?? null, pushedAt: o.pushedAt ?? null },
      total: o.total,
      voucherTotal: v?.netTotal ?? null,
      customerNote: o.customerNote ?? null,
      address: o.address ?? null,
      // Where to take it (§12): the point the phone gave, else nothing — the
      // customer's own location stays under customer.latitude/longitude.
      deliveryLocation:
        o.deliveryLatitude != null && o.deliveryLongitude != null
          ? { latitude: Number(o.deliveryLatitude), longitude: Number(o.deliveryLongitude) }
          : null,
      cancelReason: o.cancelReason ?? null,
      cancelledBy: o.cancelledBy ?? null,
      lines: await this.detailLines(o, v?.transactions ?? []),
      sale: await this.saleOf(o.saleVoucherNumber ?? sale?.voucherNumber ?? null),
      timeline: [
        { at: o.createdAt, kind: 'received' },
        ...(o.editedAt ? [{ at: o.editedAt, kind: 'edited' }] : []),
        ...(v?.isPosted ? [{ at: v.updatedAt ?? null, kind: 'confirmed' }] : []),
        ...(o.cancelledAt ? [{ at: o.cancelledAt, kind: 'cancelled' }] : []),
      ],
    };
  }

  /** The SALE that delivered an order: who made it, when, how it was paid, and its lines. */
  private async saleOf(voucherNumber: string | null) {
    if (!voucherNumber) return null;
    const sv = await this.dataSource
      .getRepository(VoucherHeader)
      .findOne({ where: { voucherNumber, transKind: 'SALE' }, relations: { transactions: true } });
    if (!sv) return null;
    const who: Array<{ name: string | null; code: string | null }> = await this.dataSource.query(
      `SELECT COALESCE(r.name_ar, u.name) AS name, r.code
         FROM users u LEFT JOIN reps r ON r.user_id = u.id WHERE u.user_number = $1 LIMIT 1`,
      [sv.userCode],
    );
    const pays: Array<{ payment_type: string; amount: string }> = await this.dataSource.query(
      `SELECT payment_type, amount FROM payments WHERE voucher_number = $1`,
      [voucherNumber],
    );
    return {
      id: sv.id,
      voucherNumber: sv.voucherNumber,
      at: sv.inDate,
      total: sv.netTotal,
      salesman: { name: who[0]?.name ?? sv.userCode, code: who[0]?.code ?? null, userCode: sv.userCode },
      payments: pays.map((p) => ({ type: p.payment_type, amount: p.amount })),
      lines: (sv.transactions ?? []).map((l) => ({
        itemNumber: l.itemNumber,
        itemName: l.itemName,
        quantity: l.itemQty,
        unitName: l.unitName ?? null,
        unitPrice: l.unitPrice,
        discount: l.discountValue,
        total: l.netTotal,
      })),
    };
  }

  /**
   * Hand a waiting order to another salesman (the office): the draft is rebuilt
   * on his name and van — same lines and prices — and he is told. With
   * `moveCustomer` the customer becomes his too (the ordinary reassignment:
   * both vans and the ERP follow), so the customer's next orders go to him.
   */
  async reassign(id: string, repId: string, moveCustomer: boolean, visibleRepIds: string[] | null) {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o || (visibleRepIds && (!o.repId || !visibleRepIds.includes(o.repId)))) {
      throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    }
    const now = await this.statusOf(o);
    if (now.status !== 'RECEIVED') {
      throw new ConflictException({ code: 'ORDER_NOT_WAITING', message: 'Only a waiting order can go to another salesman.', status: now.status });
    }
    const rep = await this.reps.findOne({ where: { id: repId } });
    if (!rep?.userId) throw new BadRequestException({ code: 'NO_SALESMAN', message: 'That salesman has no login.' });
    const owner = await this.dataSource.getRepository(User).findOne({ where: { id: rep.userId } });
    if (!owner) throw new BadRequestException({ code: 'NO_SALESMAN', message: 'That salesman has no login.' });
    const van: Array<{ wh_number: string }> = await this.dataSource.query(
      `SELECT w.wh_number FROM warehouses w WHERE w.id = $1 LIMIT 1`,
      [rep.vanId ?? null],
    );
    const storeNumber = van[0]?.wh_number ?? rep.code ?? undefined;
    const old = await this.dataSource
      .getRepository(VoucherHeader)
      .findOneOrFail({ where: { id: o.voucherId! }, relations: { transactions: true } });
    // Gift lines are recomputed by the offers on the new draft, not copied.
    const lines = (old.transactions ?? [])
      .filter((l) => !isFreeVoucherLine(l))
      .map((l) => ({
        itemNumber: l.itemNumber,
        itemName: l.itemName,
        itemQty: l.itemQty,
        unitPrice: l.unitPrice,
        discountValue: l.discountValue,
        storeNumber,
        ...(l.itemUnitId
          ? { itemUnitId: l.itemUnitId, unitCode: l.unitCode ?? undefined, unitName: l.unitName ?? undefined, unitBaseQty: l.unitBaseQty ?? undefined }
          : {}),
      }));
    const mode = await this.settings.storeOffersMode();
    // The kept discounts already include VanFlow's offers when they priced it: rebuild
    // from the store's share only, so the offers are not counted twice.
    if (mode !== 'store') {
      const units = await this.skuMap(lines);
      for (const l of lines) {
        const sku = units.get(skuKey(l))!.skuCode;
        l.discountValue = (mode === 'vanflow' ? 0 : storeDiscountFor(o.lines, sku, Number(l.itemQty))).toFixed(3);
      }
    }
    const fresh = await this.vouchers.create(
      { transKind: 'ORDER', userCode: owner.userNumber, customerNumber: old.customerNumber ?? o.customerNumber, notes: old.notes ?? undefined, isPosted: false, transactions: lines },
      { fromStore: true, storeOffers: mode !== 'store' },
    );
    await this.vouchers.remove(old.id).catch((e) => this.logger.warn(`reassign ${o.id}: old draft not removed: ${String(e)}`));
    const previousRepId = o.repId ?? null;
    await this.orders.update(o.id, { repId: rep.id, voucherId: fresh.id, voucherNumber: fresh.voucherNumber });
    if (moveCustomer) {
      const c = await this.customers.findOne({ where: { customerNumber: o.customerNumber } });
      if (c && c.repId !== rep.id) await this.customersService.reassign(c.id, rep.id);
    }
    await this.notifications
      .notifyUser(rep.userId, {
        kind: 'store-order.created',
        titleAr: 'طلب متجر حُوّل إليك',
        titleEn: 'A store order was handed to you',
        bodyAr: `طلب ${o.storeOrderNumber}`,
        bodyEn: `Order ${o.storeOrderNumber}`,
        refType: 'store-order',
        refId: o.id,
      })
      .catch((e) => this.logger.warn(`notify rep: ${String(e)}`));
    this.events.emit('store-order.changed', { id: o.id, repId: rep.id, previousRepId, status: 'RECEIVED' });
    return this.detail(o.id, null);
  }

  private async areaName(areaId: string | null): Promise<string | null> {
    if (!areaId) return null;
    const rows: Array<{ name: string | null }> = await this.dataSource.query(
      `SELECT name_ar AS name FROM customer_areas WHERE id = $1 LIMIT 1`,
      [areaId],
    );
    return rows[0]?.name ?? null;
  }

  /**
   * The order's lines for a screen, plus what the cart needs: the unit row,
   * whether a line is a gift (VanFlow offer — recomputed, never edited), and
   * the store's own share of the discount. The cart starts from that share
   * only: VanFlow's offers are evaluated again there and on the server, and
   * carrying their discount in as well would count it twice.
   */
  private async detailLines(
    o: StoreOrder,
    lines: Array<{ itemNumber: string; itemName: string; itemQty: string; unitName?: string | null; unitPrice: string; discountValue: string; netTotal: string; itemUnitId?: string | null; unitCode?: string | null }>,
  ) {
    const mode = await this.settings.storeOffersMode();
    const skus = await this.skuMap(lines);
    return lines.map((l) => {
      const free = isFreeVoucherLine(l);
      const sku = skus.get(skuKey(l))!;
      return {
        itemNumber: l.itemNumber,
        itemName: l.itemName,
        quantity: l.itemQty,
        unitName: l.unitName ?? null,
        itemUnitId: l.itemUnitId ?? null,
        unitCode: l.unitCode ?? null,
        unitPrice: l.unitPrice,
        discount: l.discountValue,
        total: l.netTotal,
        free,
        storeDiscount: free || mode === 'vanflow' ? '0.000' : storeDiscountFor(o.lines, sku.skuCode, Number(l.itemQty)).toFixed(3),
      };
    });
  }

  /**
   * The salesman handed the goods over: the confirmed ORDER becomes his SALE —
   * same lines and prices, paid in cash or on the customer's account — and the
   * order is closed (its hold released; the SALE took the goods off the van).
   * The customer's app then shows the order as delivered.
   */
  async deliver(id: string, paymentType: 'CASH' | 'CREDIT', visibleRepIds: string[] | null) {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o || (visibleRepIds && (!o.repId || !visibleRepIds.includes(o.repId)))) {
      throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    }
    // No account, no credit (§11): an app customer pays at the door.
    if (paymentType === 'CREDIT' && (o.appCustomerId || isWalkInNumber(o.customerNumber))) {
      throw new BadRequestException({
        code: 'APP_CUSTOMER_CASH_ONLY',
        message: 'This customer has no account yet: deliver for cash, or create them as a customer first.',
      });
    }
    const now = await this.statusOf(o);
    if (now.status !== 'CONFIRMED') {
      throw new ConflictException({
        code: 'ORDER_NOT_CONFIRMED',
        message: now.status === 'RECEIVED' ? 'Confirm the order before delivering it.' : `This order is already ${now.status.toLowerCase()}.`,
        status: now.status,
      });
    }
    const order = await this.dataSource
      .getRepository(VoucherHeader)
      .findOneOrFail({ where: { id: o.voucherId! }, relations: { transactions: true } });
    const lines = (order.transactions ?? []).map((l) => ({
      itemNumber: l.itemNumber,
      itemName: l.itemName,
      itemQty: l.itemQty,
      unitPrice: l.unitPrice,
      discountValue: l.discountValue,
      discountPercentage: l.discountPercentage,
      storeNumber: l.storeNumber ?? undefined,
      ...(l.itemUnitId
        ? { itemUnitId: l.itemUnitId, unitCode: l.unitCode ?? undefined, unitName: l.unitName ?? undefined, unitBaseQty: l.unitBaseQty ?? undefined }
        : {}),
    }));
    const dto: CreateVoucherDto = {
      transKind: 'SALE',
      userCode: order.userCode,
      customerNumber: order.customerNumber ?? o.customerNumber,
      referenceVoucherNumber: order.voucherNumber,
      notes: `تسليم طلب تطبيق المتجر رقم ${o.storeOrderNumber}`,
      isPosted: true,
      transactions: lines,
      payments: [{ paymentType, amount: Number(order.netTotal).toFixed(3) }],
    };
    // Same prices as the order (no second round of offers); the credit limit still applies to an on-account sale.
    const sale = await this.vouchers.create(dto, { fromStore: true });
    await this.completeFromSale(o, sale.voucherNumber);
    return { status: 'DELIVERED' as StoreOrderStatus, saleVoucherNumber: sale.voucherNumber };
  }

  // ── §8: edit, sell from the cart, push the lines back to the store ─────────

  /**
   * The salesman (or the office) changes the order's lines before confirming
   * it. VanFlow rebuilds the draft from the new lines — same salesman, van and
   * note — so every rule a new order goes through (stock units, credit,
   * offers) applies again; the old draft is deleted. Lines keep the store's
   * price and discount for SKUs the customer ordered; a SKU the salesman added
   * takes VanFlow's price. Then the store is told, so the customer sees it.
   */
  async editLines(
    id: string,
    input: Array<{ itemNumber: string; itemUnitId?: string | null; quantity: number }>,
    visibleRepIds: string[] | null,
  ) {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o || (visibleRepIds && (!o.repId || !visibleRepIds.includes(o.repId)))) {
      throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    }
    const now = await this.statusOf(o);
    if (now.status !== 'RECEIVED') {
      throw new ConflictException({
        code: 'ORDER_NOT_EDITABLE',
        message: now.status === 'CONFIRMED' ? 'A confirmed order is changed in the cart when it is delivered.' : `This order is already ${now.status.toLowerCase()}.`,
        status: now.status,
      });
    }
    const clean = input.filter((l) => Number(l.quantity) > 0);
    if (!clean.length) throw new BadRequestException({ code: 'EMPTY_ORDER', message: 'The order has no lines.' });
    const old = await this.dataSource
      .getRepository(VoucherHeader)
      .findOneOrFail({ where: { id: o.voucherId! }, relations: { transactions: true } });
    const mode = await this.settings.storeOffersMode();
    const storeNumber = old.transactions?.find((t) => t.storeNumber)?.storeNumber ?? undefined;
    const items = this.dataSource.getRepository(ItemCart);
    const units = this.dataSource.getRepository(ItemUnit);
    const lines = [];
    for (const l of clean) {
      const item = await items.findOne({ where: { itemNumber: l.itemNumber } });
      if (!item) throw new BadRequestException({ code: 'UNKNOWN_ITEM', message: `Item ${l.itemNumber} not found.` });
      const unit = l.itemUnitId
        ? await units.findOne({ where: { id: l.itemUnitId, itemId: item.id }, relations: { unit: true } })
        : null;
      if (l.itemUnitId && !unit) throw new BadRequestException({ code: 'UNKNOWN_UNIT', message: `That unit is not on item ${l.itemNumber}.` });
      const qty = Math.round(Number(l.quantity) * 1000) / 1000;
      const skuCode = unit ? (unit.erpSkuCode ?? '') : item.itemNumber;
      const storePrice = skuCode ? storePriceFor(o.lines, skuCode) : null;
      const price = storePrice ?? (unit ? Number(unit.salePrice) : Number(item.price) / 1000);
      const discount = mode === 'vanflow' || !skuCode ? 0 : storeDiscountFor(o.lines, skuCode, qty);
      lines.push({
        itemNumber: item.itemNumber,
        itemName: item.name,
        itemQty: qty.toFixed(3),
        unitPrice: price.toFixed(3),
        discountValue: Math.min(discount, qty * price).toFixed(3),
        storeNumber,
        ...(unit
          ? { itemUnitId: unit.id, unitCode: unit.unit?.code ?? undefined, unitName: unit.unit?.nameAr ?? undefined, unitBaseQty: unit.qty }
          : {}),
      });
    }
    const dto: CreateVoucherDto = {
      transKind: 'ORDER',
      userCode: old.userCode,
      customerNumber: old.customerNumber ?? o.customerNumber,
      notes: old.notes ?? undefined,
      isPosted: false,
      transactions: lines,
    };
    const fresh = await this.vouchers.create(dto, { fromStore: true, storeOffers: mode !== 'store' });
    try {
      await this.vouchers.remove(old.id);
    } catch (e) {
      this.logger.warn(`store order ${o.id}: old draft ${old.voucherNumber} not removed: ${String(e)}`);
    }
    await this.orders.update(o.id, {
      voucherId: fresh.id,
      voucherNumber: fresh.voucherNumber,
      editedAt: new Date(),
      editCount: (o.editCount ?? 0) + 1,
    });
    await this.queuePush(o.id, 'edited');
    this.events.emit('store-order.changed', { id: o.id, repId: o.repId ?? null, status: 'RECEIVED' });
    return this.detail(o.id, visibleRepIds);
  }

  /**
   * A posted SALE that references a store order's voucher delivered it: the
   * salesman opened the order in the cart and sold it (maybe changed), or used
   * the one-tap deliver. Waiting order → its draft is dropped (nothing was
   * reserved); confirmed → its hold is released (the SALE took the goods).
   * Either way the order is delivered and the store gets the sale's lines.
   */
  @OnEvent('erp.voucher.posted', { async: true })
  async onVoucherPosted(e: { voucherNumber: string; transKind: string }): Promise<void> {
    if (e?.transKind !== 'SALE') return;
    try {
      const sale = await this.dataSource
        .getRepository(VoucherHeader)
        .findOne({ where: { voucherNumber: e.voucherNumber, transKind: 'SALE' }, select: { id: true, referenceVoucherNumber: true } });
      if (!sale?.referenceVoucherNumber) return;
      const o = await this.orders.findOne({ where: { voucherNumber: sale.referenceVoucherNumber } });
      if (o) await this.completeFromSale(o, e.voucherNumber);
    } catch (err) {
      this.logger.warn(`store order from sale ${e.voucherNumber}: ${String(err)}`);
    }
  }

  /** Idempotent: the one-tap deliver and the posted-sale listener may both get here. */
  async completeFromSale(o: StoreOrder, saleVoucherNumber: string): Promise<void> {
    const now = await this.statusOf(o);
    if (now.status === 'CANCELLED') return;
    if (now.status === 'RECEIVED' && o.voucherId) {
      // Sold before anyone confirmed it: the draft reserved nothing and was never
      // sent to the ERP — drop it; the SALE is the document.
      await this.vouchers.remove(o.voucherId).catch((err) => this.logger.warn(`drop draft ${o.voucherNumber}: ${String(err)}`));
    } else if (now.status === 'CONFIRMED' && o.voucherId) {
      await this.vouchers.fulfill(o.voucherId).catch((err) => this.logger.debug(`fulfil ${o.voucherNumber}: ${String(err)}`));
    }
    if (o.saleVoucherNumber === saleVoucherNumber) return;
    await this.orders.update(o.id, { saleVoucherNumber });
    await this.queuePush(o.id, 'delivered');
    this.events.emit('store-order.changed', { id: o.id, repId: o.repId ?? null, status: 'DELIVERED' });
  }

  /** Mark the order's lines as owed to the store and try at once; the minute sweep retries. */
  async queuePush(id: string, reason: 'offers' | 'edited' | 'delivered'): Promise<void> {
    await this.orders.update(id, { pushPending: true, pushReason: reason, pushAttempts: 0, pushError: null });
    void this.pushToStore(id);
  }

  /** Send the order's current lines (the sale's, once delivered) to the store. */
  async pushToStore(id: string): Promise<boolean> {
    const o = await this.orders.findOne({ where: { id } });
    if (!o?.pushPending) return false;
    const number = o.saleVoucherNumber ?? o.voucherNumber;
    const v = number
      ? await this.dataSource
          .getRepository(VoucherHeader)
          .findOne({ where: { voucherNumber: number }, relations: { transactions: true }, withDeleted: true })
      : null;
    if (!v) {
      await this.orders.update(id, { pushPending: false, pushError: 'No voucher to send' });
      return false;
    }
    const skus = await this.skuMap(v.transactions ?? []);
    const lines = toStoreLines(v.transactions ?? [], (l) => skus.get(skuKey(l))!);
    try {
      await this.store.updateOrderLines(o.storeOrderId, {
        reason: (o.pushReason as 'offers' | 'edited' | 'delivered') ?? 'edited',
        voucherNumber: v.voucherNumber,
        lines,
        invoiceDiscount: Math.round(Number(v.totalDiscountValue || 0) * 1000) / 1000,
        total: Math.round(Number(v.netTotal || 0) * 1000) / 1000,
      });
      await this.orders.update(id, { pushPending: false, pushError: null, pushedAt: new Date() });
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.orders.update(id, { pushAttempts: (o.pushAttempts ?? 0) + 1, pushError: msg.slice(0, 500) });
      this.logger.warn(`push store order ${o.storeOrderNumber}: ${msg}`);
      return false;
    }
  }

  /** Every minute: the pushes the store did not take yet (at most 30 tries each). */
  async retryPushes(): Promise<number> {
    if (!(await this.settings.storeAppEnabled())) return 0;
    const due = await this.orders.find({
      where: { pushPending: true },
      order: { updatedAt: 'ASC' },
      take: 20,
    });
    let ok = 0;
    for (const o of due) if ((o.pushAttempts ?? 0) < 30 && (await this.pushToStore(o.id))) ok++;
    return ok;
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.sweep = setInterval(() => void this.retryPushes().catch((e) => this.logger.warn(String(e))), 60_000);
    this.sweep.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweep) clearInterval(this.sweep);
  }

  /** Each line's ERP SKU: a unit row → its ERP SKU code; the base unit → the item number. */
  private async skuMap(lines: Array<{ itemNumber: string; itemUnitId?: string | null }>) {
    const unitIds = [...new Set(lines.map((l) => l.itemUnitId).filter((x): x is string => !!x))];
    const units = unitIds.length ? await this.dataSource.getRepository(ItemUnit).find({ where: { id: In(unitIds) } }) : [];
    const unitSku = new Map(units.map((u) => [u.id, u.erpSkuCode ?? null]));
    const codes = [...new Set(lines.map((l) => (l.itemUnitId && unitSku.get(l.itemUnitId)) || l.itemNumber))];
    const maps = codes.length
      ? await this.dataSource.getRepository(ErpIdMap).find({ where: { entity: 'item', erpCode: In(codes) } })
      : [];
    const erpIdOf = new Map(maps.map((m) => [m.erpCode ?? '', m.erpId]));
    const out = new Map<string, { skuCode: string; erpSkuId: string | null }>();
    for (const l of lines) {
      const skuCode = (l.itemUnitId && unitSku.get(l.itemUnitId)) || l.itemNumber;
      out.set(skuKey(l), { skuCode, erpSkuId: erpIdOf.get(skuCode) ?? null });
    }
    return out;
  }

  /** The office or the salesman confirms: the draft ORDER is posted (stock reserved on his van, sent to the ERP). */
  async confirm(id: string): Promise<{ status: StoreOrderStatus }> {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o) throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    const now = await this.statusOf(o);
    if (now.status !== 'RECEIVED') {
      throw new ConflictException({ code: 'ORDER_NOT_WAITING', message: `This order is already ${now.status.toLowerCase()}.`, status: now.status });
    }
    await this.vouchers.post(o.voucherId!);
    this.events.emit('store-order.changed', { id: o.id, repId: o.repId ?? null, status: 'CONFIRMED' });
    return { status: 'CONFIRMED' };
  }

  async cancelFromOffice(id: string, userId: string | null, reason?: string | null): Promise<{ status: StoreOrderStatus }> {
    await this.requireEnabled();
    const o = await this.orders.findOne({ where: { id } });
    if (!o) throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Store order not found.' });
    return this.cancel(o.storeOrderId, userId ?? 'office', reason);
  }
}

const skuKey = (l: { itemNumber: string; itemUnitId?: string | null }) => `${l.itemNumber}|${l.itemUnitId ?? ''}`;

function toSalesman(r: Rep): StoreSalesman {
  return { code: r.code!.trim(), name: r.nameAr, nameEn: r.nameEn ?? null, phone: r.phone ?? null };
}
