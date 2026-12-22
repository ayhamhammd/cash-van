import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';

export type UserType = 'ADMIN' | 'MANAGER' | 'SALES' | 'DRIVER';
export type UserRole = 'admin' | 'manager' | 'supervisor' | 'viewer';

/**
 * Whether this user sees every salesman or only assigned ones.
 * 'all' is the default so existing users keep today's access — scoping only
 * applies when someone is deliberately switched. See docs/SPEC-rep-scoped-users.md.
 */
export type RepScopeMode = 'all' | 'assigned';

@Entity({ name: 'users' })
export class User extends BaseEntity {
  @Index('uq_users_user_number', { unique: true })
  @Column({ name: 'user_number', type: 'text' })
  userNumber!: string;

  @Column({ type: 'text' })
  name!: string;

  @Column({ name: 'password_hash', type: 'text', select: false })
  passwordHash!: string;

  @Column({
    name: 'user_type',
    type: 'text',
    default: 'SALES',
  })
  userType!: UserType;

  @Column({ type: 'text', nullable: true })
  email?: string | null;

  @Column({ name: 'name_ar', type: 'text', nullable: true })
  nameAr?: string | null;

  @Column({ name: 'name_en', type: 'text', nullable: true })
  nameEn?: string | null;

  @Column({ type: 'text', default: 'viewer' })
  role!: UserRole;

  @Column({ name: 'region_id', type: 'uuid', nullable: true })
  regionId?: string | null;

  @Column({ name: 'avatar_url', type: 'text', nullable: true })
  avatarUrl?: string | null;

  @Column({ name: 'last_login_at', type: 'timestamptz', nullable: true })
  lastLoginAt?: Date | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  /** True for auto-provisioned salesman logins until they set their own password. */
  @Column({ name: 'must_change_password', type: 'boolean', default: false })
  mustChangePassword!: boolean;

  @Column({ name: 'can_make_voucher', type: 'boolean', default: false })
  canMakeVoucher!: boolean;

  /**
   * The three field actions split out of can_make_voucher so an admin can switch
   * each independently. SALE creation needs can_create_sale, RETURN creation needs
   * can_create_return, and recording a collection needs can_make_collection. The
   * salesman app hides the matching button on the customer screen when the flag is
   * off, and the API refuses regardless. ORDER (and any other kind) still rides
   * can_make_voucher. Migration backfills all three from can_make_voucher.
   */
  @Column({ name: 'can_create_sale', type: 'boolean', default: false })
  canCreateSale!: boolean;

  @Column({ name: 'can_create_return', type: 'boolean', default: false })
  canCreateReturn!: boolean;

  @Column({ name: 'can_make_collection', type: 'boolean', default: false })
  canMakeCollection!: boolean;

  /**
   * May move returnable containers — receive empties back from a customer, or
   * hand crates out without a sale.
   *
   * OPT-IN (defaults false), unlike the capability flags around it. The
   * SYSTEM-OVERVIEW §4.4 rule: a permission that gives something away must not
   * be granted by omission on a server that has not heard of it. It is also
   * only half the gate — `app_settings.containers_enabled` has to be on too, so
   * switching the feature off at the office hides it from everyone regardless
   * of what was granted here.
   *
   * It does NOT widen the return permission. Container documents may name only
   * items flagged `is_returnable_container`, and at zero price; without that
   * check this flag would be a way to move any product into a van for free.
   */
  @Column({ name: 'can_handle_containers', type: 'boolean', default: false })
  canHandleContainers!: boolean;

  @Column({ name: 'can_edit_voucher', type: 'boolean', default: false })
  canEditVoucher!: boolean;

  @Column({ name: 'can_add_customer', type: 'boolean', default: false })
  canAddCustomer!: boolean;

  /**
   * May this salesman create a customer that is REAL immediately?
   * False (the default) routes their creation through admin approval instead.
   * Meaningless without canAddCustomer, which decides whether they may create at all.
   */
  @Column({ name: 'rep_scope_mode', type: 'text', default: 'all' })
  repScopeMode!: RepScopeMode;

  /**
   * May this salesman's printed receipt show the discount on each row?
   * Off by default — a per-line discount on a slip left on a counter tells the
   * next customer what rate the last one got.
   */
  @Column({ name: 'can_print_line_discount', type: 'boolean', default: false })
  canPrintLineDiscount!: boolean;

  /**
   * May this salesman take a sale on Visa? Off by default — it needs a card
   * terminal in the van and a card-clearing account on the ERP, neither of
   * which every company has.
   */
  @Column({ name: 'can_use_card_payment', type: 'boolean', default: false })
  canUseCardPayment!: boolean;

  /**
   * May this salesman pay a return back in CASH from the van? Off by default:
   * a return is then customer credit only. A cash return comes off his
   * expected cash (docs/SPEC-cash-returns.md).
   */
  @Column({ name: 'can_cash_return', type: 'boolean', default: false })
  canCashReturn!: boolean;

  @Column({ name: 'can_create_customer_direct', type: 'boolean', default: false })
  canCreateCustomerDirect!: boolean;

  /**
   * May this salesman pick the segment of a customer they create? Off by
   * default: the app hides the picker, and the server drops a segmentId sent
   * without it, so the office files the shop instead.
   */
  @Column({ name: 'can_set_customer_segment', type: 'boolean', default: false })
  canSetCustomerSegment!: boolean;

  /**
   * May this salesman pick the area (المنطقة) of a customer they create? Off by
   * default: the app hides the picker (and stops requiring it), and the server
   * drops an areaId sent without it, so the office files the shop instead.
   */
  @Column({ name: 'can_set_customer_area', type: 'boolean', default: false })
  canSetCustomerArea!: boolean;

  @Column({ name: 'can_edit_customer_credit', type: 'boolean', default: false })
  canEditCustomerCredit!: boolean;

  @Column({ name: 'can_add_items', type: 'boolean', default: false })
  canAddItems!: boolean;

  @Column({ name: 'can_edit_expiry', type: 'boolean', default: false })
  canEditExpiry!: boolean;

  /**
   * May this salesman ask for stock to be loaded onto their van?
   *
   * Off by default, like every other capability here. A rep who cannot request
   * simply has no such screen; the server refuses regardless, because the app
   * on a phone is not a place to enforce anything.
   */
  @Column({ name: 'can_request_stock', type: 'boolean', default: false })
  canRequestStock!: boolean;

  /**
   * Developer / support account: signs in from any device without the
   * administrator approval that app_settings.require_device_approval asks of
   * everyone else. Set per account by an administrator; the password is still
   * required.
   */
  @Column({ name: 'skip_device_approval', type: 'boolean', default: false })
  skipDeviceApproval!: boolean;

  /**
   * May this user decide someone else's stock request?
   *
   * Separate from the admin/manager role on purpose: deciding what goes onto a
   * van is a warehouse job, and the person who does it is not always the person
   * who runs the office. Admins pass every gate regardless of this flag.
   */
  @Column({ name: 'can_approve_stock_request', type: 'boolean', default: false })
  canApproveStockRequest!: boolean;

  /**
   * May this salesman take a partial payment on a CREDIT sale from the cart
   * (the "amount paid" field), producing a collection receipt against the
   * invoice? Per-rep permission. See docs/SPEC-pay-on-credit-sale.md.
   */
  @Column({ name: 'can_collect_on_sale', type: 'boolean', default: false })
  canCollectOnSale!: boolean;

  /**
   * Must this salesman's phone have location switched on?
   *
   * When set, the app refuses to sign in and refuses to write any document
   * — sale, return, order, collection — while the device denies location. It is
   * a REQUIREMENT rather than a capability, which is why it is not named canX:
   * granting it takes something away.
   *
   * Off by default, like everything else here. Switching it on for everyone at
   * once would lock out any rep whose permission happens to be denied when the
   * update lands, in the middle of a working day.
   */
  @Column({ name: 'require_location', type: 'boolean', default: false })
  requireLocation!: boolean;

  /**
   * Must a sale or return carry its JoFotara QR before this salesman prints it?
   *
   * When set, the app refuses to print (thermal, A4 or PDF) a sale invoice or a
   * return until the tax QR has come back from the ERP, and waits for it instead
   * of printing a copy without one. A REQUIREMENT, like requireLocation, so it is
   * not named canX: granting it takes something away.
   *
   * Off by default: switched on for everyone at once it would stop every rep
   * whose ERP files late, or not at all, from handing over any receipt.
   */
  @Column({ name: 'require_tax_qr_to_print', type: 'boolean', default: false })
  requireTaxQrToPrint!: boolean;

  /**
   * Reveals the "find customers" screen on the salesman app — GPS prospecting
   * around the rep's own position.
   *
   * Enforced, not merely cosmetic: POST /prospecting/searches accepts
   * `canManageOffers` OR `canFindCustomers`, so a rep without either is refused
   * (403) even if they call the API directly. It also hides the app screen.
   */
  @Column({ name: 'can_find_customers', type: 'boolean', default: false })
  canFindCustomers!: boolean;

  /**
   * Route-only salesman: reaches customers ONLY through the day's route, so the
   * app hides the Customers list on the home screen. A workflow restriction, not
   * a security boundary — a rep still opens a customer from a route stop, so
   * there is nothing to fence server-side. Default false: nobody is restricted
   * on upgrade.
   */
  @Column({ name: 'routes_only', type: 'boolean', default: false })
  routesOnly!: boolean;

  /**
   * Granular dashboard permission keys (e.g. "vouchers.create", "items.edit").
   * The flexible, admin-managed permission set for dashboard users. Admin role
   * implicitly has everything regardless of this list.
   */
  @Column({ name: 'permissions', type: 'jsonb', default: () => "'[]'::jsonb" })
  permissions!: string[];
}
