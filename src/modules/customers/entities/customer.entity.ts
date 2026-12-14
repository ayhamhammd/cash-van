import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';

export type CustomerType = 'CASH' | 'CREDIT' | 'WHOLESALE' | 'RETAIL';
export type CustomerCategory = 'retail' | 'wholesale' | 'horeca' | 'pharmacy' | string;

/** How a customer record came into existence. */
export type CustomerSource = 'MANUAL' | 'PROSPECTING' | 'IMPORT' | 'ERP';

export type RepSource = 'DIRECT' | 'AREA';

@Entity({ name: 'customers' })
export class Customer extends BaseEntity {
  @Index('uq_customers_customer_number', { unique: true })
  @Column({ name: 'customer_number', type: 'text' })
  customerNumber!: string;

  @Column({ name: 'customer_name', type: 'text' })
  customerName!: string;

  // ---- VanFlow bilingual + contact ----
  @Column({ name: 'name_ar', type: 'text' })
  nameAr!: string;

  @Column({ name: 'name_en', type: 'text', nullable: true })
  nameEn?: string | null;

  @Column({ type: 'text', nullable: true })
  phone?: string | null;

  @Column({ name: 'phone_hash', type: 'text', nullable: true, select: false })
  phoneHash?: string | null;

  @Column({ name: 'address_ar', type: 'text', nullable: true })
  addressAr?: string | null;

  @Column({ type: 'text', nullable: true })
  city?: string | null;

  @Column({ name: 'city_code', type: 'text', nullable: true })
  cityCode?: string | null;

  @Column({ type: 'text', nullable: true })
  location?: string | null;

  @Column({ type: 'numeric', precision: 9, scale: 6, nullable: true })
  longitude?: string | null;

  @Column({ type: 'numeric', precision: 9, scale: 6, nullable: true })
  latitude?: string | null;

  // ---- assignment ----
  @Index('idx_customers_rep_id')
  @Column({ name: 'rep_id', type: 'uuid', nullable: true })
  repId?: string | null;

  @Index('idx_customers_region_id')
  @Column({ name: 'region_id', type: 'uuid', nullable: true })
  regionId?: string | null;

  /** The customer's area (customer_areas). One per customer; null is "no area". */
  @Index('idx_customers_area')
  @Column({ name: 'area_id', type: 'uuid', nullable: true })
  areaId?: string | null;

  /**
   * The customer's area in the location tree (an AREA node of `locations`).
   * Used instead of area_id when app_settings.location_mode is TREE; both are
   * kept so the office can switch modes without losing either.
   */
  /**
   * Why rep_id holds what it holds: DIRECT (someone chose him for this
   * customer — an area change never overrides it), AREA (resolved from the
   * customer's area in the tree, and follows it), or null (no salesman).
   */
  @Column({ name: 'rep_source', type: 'text', nullable: true })
  repSource?: RepSource | null;

  /**
   * The salesman code the ERP reported for this customer on the last pull, and
   * when. Lets the pull apply only what CHANGED in the ERP rather than copying
   * its state over VanFlow's — see erp-sync/customer-salesman-sync.ts. Null
   * `erpSalesmanSeenAt` means no pull has read this customer yet.
   */
  @Column({ name: 'erp_salesman_code', type: 'text', nullable: true })
  erpSalesmanCode?: string | null;

  @Column({ name: 'erp_salesman_seen_at', type: 'timestamptz', nullable: true })
  erpSalesmanSeenAt?: Date | null;

  @Index('idx_customers_location')
  @Column({ name: 'location_id', type: 'uuid', nullable: true })
  locationId?: string | null;

  @Index('idx_customers_category')
  @Column({ type: 'text', nullable: true })
  category?: CustomerCategory | null;

  // ---- commercial ----
  @Column({
    name: 'credit_limit',
    type: 'numeric',
    precision: 14,
    scale: 3,
    default: 0,
  })
  creditLimit!: string;

  @Column({ name: 'payment_terms', type: 'integer', default: 30 })
  paymentTerms!: number;

  /** AR credit hold — when true, block ALL credit (on-account) sales regardless of
   * limit. Mirrored from the ERP customer. See docs/SPEC-accounts-receivable.md. */
  @Column({ name: 'credit_hold', type: 'boolean', default: false })
  creditHold!: boolean;

  @Column({ name: 'customer_type', type: 'text', default: 'CASH' })
  customerType!: CustomerType;

  @Column({
    name: 'total_debt',
    type: 'numeric',
    precision: 14,
    scale: 3,
    default: 0,
  })
  totalDebt!: string;

  @Column({
    name: 'total_credit',
    type: 'numeric',
    precision: 14,
    scale: 3,
    default: 0,
  })
  totalCredit!: string;

  /** Email — mirrors the ERP customer's email. */
  @Column({ type: 'text', nullable: true })
  email?: string | null;

  // ---- JoFotara buyer identity (required for invoices >= 10,000 JOD) ----
  @Column({ type: 'text', nullable: true })
  tin?: string | null;

  @Column({ type: 'text', nullable: true })
  nin?: string | null;

  @Column({ name: 'passport_number', type: 'text', nullable: true })
  passportNumber?: string | null;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  // ---- ERP customer pricing (mirrored from the ERP; see customer_prices) ----
  /** The ERP price list assigned to this customer (informational). */
  @Column({ name: 'erp_price_list_id', type: 'text', nullable: true })
  erpPriceListId?: string | null;

  @Column({ name: 'erp_price_list_name', type: 'text', nullable: true })
  erpPriceListName?: string | null;

  /** When false, the rep may NOT edit the contracted price in the app. */
  @Column({ name: 'allow_manual_price_edit', type: 'boolean', default: true })
  allowManualPriceEdit!: boolean;

  /** Assigned price list (FK → price_lists.id; local or ERP-mirrored). Drives
   * resolution: price-list item price applies unless a customer_prices override wins. */
  @Column({ name: 'price_list_id', type: 'uuid', nullable: true })
  priceListId?: string | null;

  // ---- Tax exemption (mirrors the ERP customer) ----------------------------
  /**
   * When true, every voucher created for this customer is an EXEMPT voucher:
   * its tax is zero and the exemption is frozen onto the document.
   * Current state only — a voucher never reads this after it is created.
   */
  @Column({ name: 'is_tax_exempt', type: 'boolean', default: false })
  isTaxExempt!: boolean;

  /** FULL_EXEMPTION | VAT_EXEMPTION | SPECIAL_APPROVAL (ERP vocabulary). */
  @Column({ name: 'tax_exemption_type', type: 'text', nullable: true })
  taxExemptionType?: string | null;

  /** The certificate/decision number printed on the exempt invoice. */
  @Column({ name: 'tax_exemption_number', type: 'text', nullable: true })
  taxExemptionNumber?: string | null;

  @Column({ name: 'tax_exemption_reason', type: 'text', nullable: true })
  taxExemptionReason?: string | null;

  /**
   * Validity window. A sale outside it is NOT exempt even when the flag is on —
   * an expired certificate is not an exemption, and charging no tax on it is the
   * company's liability, not the customer's.
   */
  @Column({ name: 'tax_exemption_valid_from', type: 'timestamptz', nullable: true })
  taxExemptionValidFrom?: Date | null;

/**
   * Where this customer came from. 'PROSPECTING' means a rep or the office
   * filed it from a Find Customers search rather than typing it in.
   *
   * A column rather than a reverse lookup through prospects.matched_customer_id:
   * the new-customers report counts by source over a date window, and a join
   * per row cannot be indexed for that.
   */
  @Index('idx_customers_source_created', ['source', 'createdAt'])
  @Column({ type: 'text', default: 'MANUAL' })
  source!: CustomerSource;

  /** The lead it was created from, when source is 'PROSPECTING'. */
  @Column({ name: 'source_prospect_id', type: 'uuid', nullable: true })
  sourceProspectId?: string | null;

    @Column({ name: 'tax_exemption_valid_to', type: 'timestamptz', nullable: true })
  taxExemptionValidTo?: Date | null;

  /** When the office switched this customer on for the store app (docs/SPEC-store-app.md). Null = not on the app. */
  @Column({ name: 'store_app_activated_at', type: 'timestamptz', nullable: true })
  storeAppActivatedAt?: Date | null;

  /** The phone the customer signs in to the store app with. */
  @Column({ name: 'store_app_phone', type: 'text', nullable: true })
  storeAppPhone?: string | null;
}
