import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';

import { Customer } from '../customers/entities/customer.entity';
import { CustomersService } from '../customers/customers.service';
import { ErpIdMap } from '../erp-sync/entities/erp-id-map.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import { Rep } from '../reps/entities/rep.entity';
import { StoreAppCustomer } from './entities/store-app-customer.entity';
import { StoreClient } from './store-client';

/**
 * Orders of app customers without an account go under their salesman's own
 * walk-in customer, "عميل المتجر – <salesman>", numbered STORE-APP-<rep code>
 * (§11). STORE-APP alone is the shared one older orders used.
 */
export const STORE_WALKIN_NUMBER = 'STORE-APP';
const STORE_WALKIN_NAME_AR = 'عميل المتجر';
const STORE_WALKIN_NAME_EN = 'Store customer';

/** The walk-in customer number of one salesman. */
export function walkInNumber(repCode: string): string {
  return `${STORE_WALKIN_NUMBER}-${repCode.trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`;
}

/** Is this one of the store's walk-in customers (no account: cash only)? */
export function isWalkInNumber(customerNumber: string | null | undefined): boolean {
  return !!customerNumber && (customerNumber === STORE_WALKIN_NUMBER || customerNumber.startsWith(`${STORE_WALKIN_NUMBER}-`));
}

/**
 * Worth creating as a customer (§11): [orders] orders in the window, or their
 * total reaching [total]. A rule set to 0 is off.
 */
export function worthCreating(stats: { orders: number; total: number }, rule: { orders: number; total: number }): boolean {
  return (rule.orders > 0 && stats.orders >= rule.orders) || (rule.total > 0 && stats.total >= rule.total);
}

/** Jordan phone → comparable digits: "+962 79…", "0079…", "079…" and "79…" are one phone. */
export function phoneDigits(raw: string | null | undefined): string {
  let d = (raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00962')) d = d.slice(5);
  else if (d.startsWith('962')) d = d.slice(3);
  return d.replace(/^0+/, '');
}

/** The same normalisation in SQL, for matching stored phones. */
const PHONE_SQL = (col: string) =>
  `regexp_replace(regexp_replace(regexp_replace(COALESCE(${col}, ''), '\\D', '', 'g'), '^(00962|962)', ''), '^0+', '')`;

export interface ClaimedCustomer {
  customerNumber: string;
  erpCustomerId: string | null;
  erpCustomerCode: string;
  name: string;
  salesman: { code: string; name: string; nameEn: string | null; phone: string | null } | null;
}

export interface AppCustomerView {
  id: string;
  storeUserId: string;
  name: string;
  displayName: string;
  phone: string;
  address: string | null;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  repId: string | null;
  repName: string | null;
  /** Orders and their total within the suggestion window (§11). */
  recentOrders: number;
  recentTotal: number;
  /** Keeps ordering: worth creating as a customer. */
  suggested: boolean;
  customerId: string | null;
  customerNumber: string | null;
  convertedAt: Date | null;
  createdAt: Date;
  orders: number;
}

/**
 * Store-app customers VanFlow does not know yet (docs/SPEC-store-app.md §10):
 *
 *  - a store account whose phone is a VanFlow customer's IS that customer (claim);
 *  - otherwise, once the customer picks a salesman, they appear on his phone as
 *    "عميل التطبيق – name" and their orders reach him under the shared
 *    "عميل المتجر" customer;
 *  - the salesman taps "create as customer": a real customer, prefilled from the
 *    app, linked back to the store account — later orders go under it.
 */
@Injectable()
export class StoreAppCustomersService {
  private readonly logger = new Logger(StoreAppCustomersService.name);
  private readonly walkInIds = new Map<string, string>();

  constructor(
    @InjectRepository(StoreAppCustomer) private readonly appCustomers: Repository<StoreAppCustomer>,
    @InjectRepository(Customer) private readonly customers: Repository<Customer>,
    @InjectRepository(Rep) private readonly reps: Repository<Rep>,
    private readonly customersService: CustomersService,
    private readonly notifications: NotificationsService,
    private readonly store: StoreClient,
    private readonly events: EventEmitter2,
    private readonly dataSource: DataSource,
    private readonly settings: SettingsService,
  ) {}

  // ── claim: the same phone is the same customer ─────────────────────────────

  /**
   * The store asks for the customer with this phone — one the store verified.
   * Exactly one active customer (by phone, or the phone their app was activated
   * with) is that customer: switched on for the store app and returned with its
   * ERP refs and salesman. None, or several sharing the phone, is 404: nobody
   * gets attached to a stranger's account on a guess.
   */
  async claimByPhone(phone: string): Promise<ClaimedCustomer> {
    const digits = phoneDigits(phone);
    if (digits.length < 8) throw new BadRequestException({ code: 'INVALID_PHONE', message: 'Not a phone number.' });
    const rows: Array<{ id: string }> = await this.dataSource.query(
      `SELECT c.id FROM customers c
        WHERE c.is_active = true AND c.customer_number <> $2 AND c.customer_number NOT LIKE $2 || '-%'
          AND (${PHONE_SQL('c.phone')} = $1 OR ${PHONE_SQL('c.store_app_phone')} = $1)
        LIMIT 2`,
      [digits, STORE_WALKIN_NUMBER],
    );
    if (rows.length !== 1) {
      throw new NotFoundException({
        code: rows.length ? 'PHONE_AMBIGUOUS' : 'NO_CUSTOMER_WITH_PHONE',
        message: rows.length ? 'Several customers share this phone.' : 'No customer has this phone.',
      });
    }
    const c = await this.customers.findOneOrFail({ where: { id: rows[0]!.id } });
    await this.customers.update({ id: c.id }, {
      storeAppActivatedAt: c.storeAppActivatedAt ?? new Date(),
      storeAppPhone: c.storeAppPhone ?? phone.trim(),
    });
    // A pending app-customer row for the same phone is now this customer.
    await this.dataSource.query(
      `UPDATE store_app_customers SET customer_id = $1, converted_at = COALESCE(converted_at, now()), updated_at = now()
        WHERE converted_at IS NULL AND ${PHONE_SQL('phone')} = $2`,
      [c.id, digits],
    );
    return this.claimed(c);
  }

  private async claimed(c: Customer): Promise<ClaimedCustomer> {
    const map = await this.dataSource.getRepository(ErpIdMap).findOne({ where: { entity: 'customer', localId: c.customerNumber } });
    const rep = c.repId ? await this.reps.findOne({ where: { id: c.repId } }) : null;
    return {
      customerNumber: c.customerNumber,
      erpCustomerId: map?.erpId ?? null,
      erpCustomerCode: map?.erpCode ?? c.customerNumber,
      name: c.nameAr || c.customerName,
      salesman: rep?.code ? { code: rep.code.trim(), name: rep.nameAr, nameEn: rep.nameEn ?? null, phone: rep.phone ?? null } : null,
    };
  }

  // ── app customers ──────────────────────────────────────────────────────────

  /**
   * An app customer VanFlow does not know picked (or changed) their salesman.
   * The salesman is told the first time, and again when the customer moves to
   * him. Already created as a customer → that customer's number comes back, so
   * the store links the account.
   */
  async upsert(storeUserId: string, input: {
    name: string; phone: string; address?: string; city?: string; latitude?: number; longitude?: number; salesmanCode: string;
  }): Promise<{ appCustomerId: string; customerNumber: string | null; salesman: ClaimedCustomer['salesman'] }> {
    const rep = await this.salesmanByCode(input.salesmanCode);
    let row = await this.appCustomers.findOne({ where: { storeUserId } });
    const isNew = !row;
    const movedTo = !isNew && row!.repId !== rep.id;
    row = this.appCustomers.create({
      ...(row ?? {}),
      storeUserId,
      name: input.name.trim(),
      phone: input.phone.trim(),
      address: input.address?.trim() || row?.address || null,
      city: input.city?.trim() || row?.city || null,
      latitude: input.latitude != null ? String(input.latitude) : row?.latitude ?? null,
      longitude: input.longitude != null ? String(input.longitude) : row?.longitude ?? null,
      repId: rep.id,
    });
    row = await this.appCustomers.save(row);
    if ((isNew || movedTo) && !row.convertedAt && rep.userId) {
      const notice = {
        kind: 'store-app.app-customer',
        titleAr: 'عميل جديد من تطبيق المتجر',
        titleEn: 'New customer from the store app',
        bodyAr: `${row.name} · ${row.phone} — اختارك مندوباً. أنشئه كعميل من «عملاء التطبيق».`,
        bodyEn: `${row.name} · ${row.phone} picked you. Create them as a customer from "App customers".`,
        refType: 'store-app-customer',
        refId: row.id,
      };
      await this.notifications.notifyUser(rep.userId, notice).catch((e) => this.logger.warn(`notify rep: ${String(e)}`));
      await this.notifications.notifyManagers(notice, rep.userId).catch((e) => this.logger.warn(`notify managers: ${String(e)}`));
      this.events.emit('store-app-customer.changed', { id: row.id, repId: rep.id });
    }
    const customer = row.customerId ? await this.customers.findOne({ where: { id: row.customerId } }) : null;
    return {
      appCustomerId: row.id,
      customerNumber: customer?.customerNumber ?? null,
      salesman: rep.code ? { code: rep.code.trim(), name: rep.nameAr, nameEn: rep.nameEn ?? null, phone: rep.phone ?? null } : null,
    };
  }

  async byStoreUser(storeUserId: string): Promise<StoreAppCustomer | null> {
    return this.appCustomers.findOne({ where: { storeUserId } });
  }

  /** The app customers a salesman (or the office) sees: his own, unless all reps are visible. */
  async list(status: 'pending' | 'converted' | 'all', visibleRepIds: string[] | null): Promise<AppCustomerView[]> {
    const rule = await this.settings.storeSuggestRule();
    const where: string[] = [];
    const params: unknown[] = [rule.days];
    if (status === 'pending') where.push('a.converted_at IS NULL');
    if (status === 'converted') where.push('a.converted_at IS NOT NULL');
    if (visibleRepIds) {
      params.push(visibleRepIds);
      where.push(`a.rep_id = ANY($${params.length}::uuid[])`);
    }
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT a.*, r.name_ar AS rep_name, c.customer_number,
              (SELECT count(*)::int FROM store_orders so WHERE so.app_customer_id = a.id) AS orders,
              recent.n AS recent_orders, recent.total AS recent_total
         FROM store_app_customers a
         LEFT JOIN LATERAL (
           SELECT count(*)::int AS n, COALESCE(sum(so.total), 0)::numeric AS total
             FROM store_orders so
            WHERE so.app_customer_id = a.id AND so.cancelled_at IS NULL
              AND so.created_at >= now() - make_interval(days => $1::int)
         ) recent ON true
         LEFT JOIN reps r ON r.id = a.rep_id
         LEFT JOIN customers c ON c.id = a.customer_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.converted_at NULLS FIRST, a.suggested_at DESC NULLS LAST, a.created_at DESC
        LIMIT 500`,
      params,
    );
    return rows.map((r) => toView(r, rule));
  }

  async one(id: string, visibleRepIds: string[] | null): Promise<AppCustomerView> {
    const [row] = (await this.list('all', visibleRepIds)).filter((r) => r.id === id);
    if (!row) throw new NotFoundException('App customer not found');
    return row;
  }

  /**
   * The salesman (or the office) creates the app customer as a real customer:
   * the app's name, phone, address and location prefill it, the salesman who was
   * picked owns it, and the store account is linked to it — its later orders go
   * under this customer instead of "عميل المتجر".
   */
  async convert(
    id: string,
    actor: { userId: string; visibleRepIds: string[] | null },
    overrides: { name?: string; phone?: string; address?: string; areaId?: string } = {},
  ): Promise<{ customerId: string; customerNumber: string; linked: boolean }> {
    const row = await this.appCustomers.findOne({ where: { id } });
    if (!row) throw new NotFoundException('App customer not found');
    if (actor.visibleRepIds && (!row.repId || !actor.visibleRepIds.includes(row.repId))) {
      throw new ForbiddenException('This app customer belongs to another salesman.');
    }
    if (row.convertedAt && row.customerId) {
      const c = await this.customers.findOneOrFail({ where: { id: row.customerId } });
      return { customerId: c.id, customerNumber: c.customerNumber, linked: !!c.storeAppActivatedAt };
    }
    const name = (overrides.name ?? row.name).trim();
    const phone = (overrides.phone ?? row.phone).trim();
    const customer = await this.customersService.create({
      customerName: name,
      nameAr: name,
      phone,
      addressAr: (overrides.address ?? row.address) || undefined,
      city: row.city ?? undefined,
      latitude: row.latitude ?? undefined,
      longitude: row.longitude ?? undefined,
      repId: row.repId ?? undefined,
      areaId: overrides.areaId,
    });
    await this.appCustomers.update({ id: row.id }, { customerId: customer.id, convertedAt: new Date(), convertedBy: actor.userId });

    // Link the store account: the store finds it by this phone and attaches it to the new customer.
    let linked = false;
    try {
      const map = await this.dataSource.getRepository(ErpIdMap).findOne({ where: { entity: 'customer', localId: customer.customerNumber } });
      const rep = row.repId ? await this.reps.findOne({ where: { id: row.repId } }) : null;
      await this.store.activate({
        customerNumber: customer.customerNumber,
        erpCustomerId: map?.erpId ?? null,
        erpCustomerCode: map?.erpCode ?? customer.customerNumber,
        name,
        phone: row.phone,
        salesman: rep?.code ? { code: rep.code.trim(), name: rep.nameAr, phone: rep.phone ?? null } : null,
      });
      await this.customers.update({ id: customer.id }, { storeAppActivatedAt: new Date(), storeAppPhone: row.phone });
      linked = true;
    } catch (e) {
      // The customer exists either way; the store links it the next time it asks (claim by phone).
      this.logger.warn(`link store account for ${customer.customerNumber}: ${String(e)}`);
    }
    this.events.emit('store-app-customer.changed', { id: row.id, repId: row.repId });
    return { customerId: customer.id, customerNumber: customer.customerNumber, linked };
  }

  // ── the shared "عميل المتجر" customer ──────────────────────────────────────

  /**
   * The salesman's own "عميل المتجر – <name>": created on first use, like any
   * customer (so the ERP gets it too), owned by that salesman. One per
   * salesman, however many app customers order — never one account each.
   */
  async walkInCustomer(rep: Rep): Promise<Customer> {
    const cachedId = this.walkInIds.get(rep.id);
    if (cachedId) {
      const cached = await this.customers.findOne({ where: { id: cachedId } });
      if (cached) return cached;
    }
    const number = walkInNumber(rep.code ?? rep.id.slice(0, 8));
    let c = await this.customers.findOne({ where: { customerNumber: number } });
    if (!c) {
      c = await this.customersService.create({
        customerNumber: number,
        customerName: `${STORE_WALKIN_NAME_AR} – ${rep.nameAr}`,
        nameAr: `${STORE_WALKIN_NAME_AR} – ${rep.nameAr}`,
        nameEn: `${STORE_WALKIN_NAME_EN} – ${rep.nameEn || rep.nameAr}`,
        repId: rep.id,
      });
    }
    this.walkInIds.set(rep.id, c.id);
    return c;
  }

  /**
   * After an app customer's order: once they keep ordering (§11), tell their
   * salesman — once — that creating them as a customer is worth it.
   */
  async suggestIfWorth(appCustomerId: string): Promise<boolean> {
    const row = await this.appCustomers.findOne({ where: { id: appCustomerId } });
    if (!row || row.convertedAt || row.suggestedAt || !row.repId) return false;
    const rule = await this.settings.storeSuggestRule();
    const [stats]: Array<{ n: number; total: string }> = await this.dataSource.query(
      `SELECT count(*)::int AS n, COALESCE(sum(total), 0) AS total
         FROM store_orders
        WHERE app_customer_id = $1 AND cancelled_at IS NULL
          AND created_at >= now() - make_interval(days => $2::int)`,
      [row.id, rule.days],
    );
    if (!worthCreating({ orders: Number(stats?.n ?? 0), total: Number(stats?.total ?? 0) }, rule)) return false;
    const claimed = await this.appCustomers.update({ id: row.id, suggestedAt: IsNull() }, { suggestedAt: new Date() });
    if (!claimed.affected) return false;
    const rep = await this.reps.findOne({ where: { id: row.repId } });
    if (rep?.userId) {
      const notice = {
        kind: 'store-app.app-customer',
        titleAr: 'عميل تطبيق يكرّر الطلب',
        titleEn: 'An app customer keeps ordering',
        bodyAr: `${row.name} · ${row.phone} — ${stats?.n ?? 0} طلبات خلال ${rule.days} يوماً. أنشئه كعميل من «عملاء التطبيق».`,
        bodyEn: `${row.name} · ${row.phone} — ${stats?.n ?? 0} orders in ${rule.days} days. Create them as a customer from "App customers".`,
        refType: 'store-app-customer',
        refId: row.id,
      };
      await this.notifications.notifyUser(rep.userId, notice).catch((e) => this.logger.warn(`notify rep: ${String(e)}`));
    }
    this.events.emit('store-app-customer.changed', { id: row.id, repId: row.repId });
    return true;
  }

  /** A salesman who can take store orders and customers. */
  async salesmanByCode(code: string): Promise<Rep> {
    const rep = await this.reps.findOne({ where: { code: code.trim() } });
    if (!rep || !rep.isActive || rep.isFrozen || rep.kind === 'DELIVERY' || !rep.userId) {
      throw new NotFoundException({ code: 'SALESMAN_NOT_FOUND', message: `No salesman ${code} can take customers.` });
    }
    return rep;
  }

  /** Reps with a pending app customer — for counts on the phone's home screen. */
  async pendingCount(visibleRepIds: string[] | null): Promise<number> {
    return this.appCustomers.count({
      where: { convertedAt: IsNull(), ...(visibleRepIds ? { repId: In(visibleRepIds) } : { repId: Not(IsNull()) }) },
    });
  }
}

function toView(r: Record<string, unknown>, rule: { orders: number; total: number }): AppCustomerView {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const recentOrders = Number(r.recent_orders ?? 0);
  const recentTotal = Number(r.recent_total ?? 0);
  return {
    id: String(r.id),
    storeUserId: String(r.store_user_id),
    name: String(r.name),
    displayName: `عميل التطبيق – ${String(r.name)}`,
    phone: String(r.phone),
    address: (r.address as string) ?? null,
    city: (r.city as string) ?? null,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    repId: (r.rep_id as string) ?? null,
    repName: (r.rep_name as string) ?? null,
    recentOrders,
    recentTotal,
    suggested: !r.converted_at && (!!r.suggested_at || worthCreating({ orders: recentOrders, total: recentTotal }, rule)),
    customerId: (r.customer_id as string) ?? null,
    customerNumber: (r.customer_number as string) ?? null,
    convertedAt: (r.converted_at as Date) ?? null,
    createdAt: r.created_at as Date,
    orders: Number(r.orders ?? 0),
  };
}
