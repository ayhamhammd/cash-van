import {
  Column,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/** Whether unit prices already include tax (INCLUSIVE) or tax is added on top (EXCLUSIVE). */
export type TaxCalcMethod = 'INCLUSIVE' | 'EXCLUSIVE';
export const LOCATION_MODES = ['FLAT', 'TREE'] as const;
export type LocationMode = (typeof LOCATION_MODES)[number];

/** Whose offers price a store-app order. */
export type StoreOffersMode = 'store' | 'vanflow' | 'both';
export const STORE_OFFERS_MODES: StoreOffersMode[] = ['store', 'vanflow', 'both'];

@Entity({ name: 'app_settings' })
export class AppSettings {
  /** Single-row table — id is always 1 (enforced by CHECK constraint at DB level). */
  @PrimaryColumn({ type: 'smallint', default: 1 })
  id!: number;

  /** Single-tenant company id echoed/validated by the mobile BFF (e.g. "C001"). */
  @Column({ name: 'company_number', type: 'text', default: 'C001' })
  companyNumber!: string;

  @Column({ name: 'logo_url', type: 'text', nullable: true })
  logoUrl?: string | null;

  @Column({ name: 'company_name_ar', type: 'text' })
  companyNameAr!: string;

  @Column({ name: 'company_name_en', type: 'text', nullable: true })
  companyNameEn?: string | null;

  @Column({ name: 'seller_tin', type: 'text', nullable: true })
  sellerTin?: string | null;

  @Column({ name: 'seller_address', type: 'text', nullable: true })
  sellerAddress?: string | null;

  @Column({ name: 'seller_phone', type: 'text', nullable: true })
  sellerPhone?: string | null;

  @Column({ name: 'seller_city_code', type: 'text', nullable: true })
  sellerCityCode?: string | null;

  /** How prices relate to tax for this company (price tax-inclusive vs exclusive). */
  @Column({ name: 'tax_calc_method', type: 'text', default: 'EXCLUSIVE' })
  taxCalcMethod!: TaxCalcMethod;

  @Column({ type: 'text', default: 'Asia/Amman' })
  timezone!: string;

  @Column({ type: 'text', default: 'ar' })
  locale!: string;

  @Column({ name: 'ai_chat_quota', type: 'integer', default: 200 })
  aiChatQuota!: number;

  @Column({ name: 'ai_infer_quota', type: 'integer', default: 1000 })
  aiInferQuota!: number;

  @Column({ name: 'jofotara_client_id', type: 'text', nullable: true })
  jofotaraClientId?: string | null;

  @Column({ name: 'jofotara_secret_key_encrypted', type: 'text', nullable: true, select: false })
  jofotaraSecretKeyEncrypted?: string | null;

  @Column({ name: 'jofotara_secret_last4', type: 'text', nullable: true })
  jofotaraSecretLast4?: string | null;

  @Column({ name: 'jofotara_sandbox', type: 'boolean', default: true })
  jofotaraSandbox!: boolean;

  // ── ERP (erp-saas) integration ────────────────────────────────────────────
  /** The toggle: work WITH the ERP (sync items/units/stores/stock) or standalone. */
  /**
   * Seat licensing master switch. OFF by default so an existing installation
   * upgrades to a no-op — turning it on is a deliberate act per client, never a
   * side effect of deploying.
   */
  @Column({ name: 'salesman_activation_enabled', type: 'boolean', default: false })
  salesmanActivationEnabled!: boolean;

  /**
   * Web sign-ins from a browser not trusted for that user wait for an
   * administrator (see LoginApprovalsService). Off by default.
   */
  @Column({ name: 'require_device_approval', type: 'boolean', default: false })
  requireDeviceApproval!: boolean;

  /**
   * Returnable containers: track the empty bucket/crate a product ships in, as
   * van stock and as a per-customer obligation.
   *
   * Carried to the handset on `GET /company-info` like `damagedReturnsEnabled`,
   * so it holds offline. Off by default: with no container items linked every
   * balance is zero anyway, so this flag is what makes the screens and the rep's
   * actions appear at all.
   */
  @Column({ name: 'containers_enabled', type: 'boolean', default: false })
  containersEnabled!: boolean;

  /**
   * Delivery reps may record an INCREASE request (the customer takes more than
   * invoiced) for the office to invoice later (docs/SPEC-delivery-rep.md §3.2).
   * Off by default. Served in company-info.
   */
  /**
   * Master switch for Delivery & collection. Off: the delivery screens are
   * hidden and the two delivery sub-flags below have no effect (they keep their
   * stored values). Served in company-info and the settings view.
   */
  @Column({ name: 'delivery_enabled', type: 'boolean', default: false })
  deliveryEnabled!: boolean;

  /** Item targets per salesman (Program features). Off ⇒ hidden, stored rows kept. */
  @Column({ name: 'item_targets_enabled', type: 'boolean', default: false })
  itemTargetsEnabled!: boolean;

  /**
   * The customers' store app (7StorePlace) is connected (Program features,
   * docs/SPEC-store-app.md). Off: the store's calls are refused and the
   * dashboard hides activation and store orders; nothing stored is lost.
   */
  @Column({ name: 'store_app_enabled', type: 'boolean', default: false })
  storeAppEnabled!: boolean;

  /**
   * Whose offers price a store-app order (docs/SPEC-store-app.md §8):
   * 'store' — the store's discounts only (default); 'vanflow' — VanFlow's
   * offers instead; 'both' — the store's discounts, then VanFlow's on top.
   */
  @Column({ name: 'store_offers_mode', type: 'text', default: 'store' })
  storeOffersMode!: StoreOffersMode;

  /**
   * When an app customer without an account is worth creating as a customer
   * (docs/SPEC-store-app.md §11): this many orders within [storeSuggestDays]
   * days, or orders totalling [storeSuggestTotal] JOD. 0 switches a rule off.
   */
  @Column({ name: 'store_suggest_orders', type: 'integer', default: 3 })
  storeSuggestOrders!: number;

  @Column({ name: 'store_suggest_days', type: 'integer', default: 30 })
  storeSuggestDays!: number;

  @Column({ name: 'store_suggest_total', type: 'numeric', precision: 14, scale: 3, default: 100 })
  storeSuggestTotal!: string;

  /** The store backend's origin, e.g. https://api.store.example.com — VanFlow calls it to activate customers. */
  @Column({ name: 'store_base_url', type: 'text', nullable: true })
  storeBaseUrl?: string | null;

  /**
   * The key both sides put on every call between them. Sealed, not hashed:
   * VanFlow checks the store's calls with it AND sends it on its own.
   */
  @Column({ name: 'store_key_encrypted', type: 'text', nullable: true, select: false })
  storeKeyEncrypted?: string | null;

  @Column({ name: 'store_key_last4', type: 'text', nullable: true })
  storeKeyLast4?: string | null;

  @Column({ name: 'delivery_increase_requests', type: 'boolean', default: false })
  deliveryIncreaseRequests!: boolean;

  /**
   * A delivery needs a photo and a signature (a refusal a photo only). On by
   * default; the company may relax it. Served in company-info.
   */
  @Column({ name: 'delivery_proof_required', type: 'boolean', default: true })
  deliveryProofRequired!: boolean;

  /**
   * How customers' locations are organised: FLAT = the customer_areas list,
   * TREE = the locations tree (country › governorate › area). Changed only
   * through POST /locations/mode, never by a settings PATCH — switching has
   * side effects the plain PATCH cannot preview.
   */
  @Column({ name: 'location_mode', type: 'text', default: 'FLAT' })
  locationMode!: LocationMode;

  @Column({ name: 'erp_sync_enabled', type: 'boolean', default: false })
  erpSyncEnabled!: boolean;

  /** ERP origin (e.g. https://erp.example.com); the API base "/api/v1" is appended. */
  @Column({ name: 'erp_base_url', type: 'text', nullable: true })
  erpBaseUrl?: string | null;

  @Column({ name: 'erp_api_key_encrypted', type: 'text', nullable: true, select: false })
  erpApiKeyEncrypted?: string | null;

  @Column({ name: 'erp_api_key_last4', type: 'text', nullable: true })
  erpApiKeyLast4?: string | null;

  @Column({ name: 'erp_last_sync_at', type: 'timestamptz', nullable: true })
  erpLastSyncAt?: Date | null;

  /**
   * When ON (default), posted vouchers + confirmed collections push to the ERP
   * automatically. When OFF, nothing auto-pushes — they wait in the "ERP Export"
   * page to be exported manually.
   */
  @Column({ name: 'erp_direct_export', type: 'boolean', default: true })
  erpDirectExport!: boolean;

  /** The cash-van store that the ERP's van warehouse maps to (for stock sync). */
  @Column({ name: 'erp_van_store', type: 'text', nullable: true })
  erpVanStore?: string | null;

  /** ERP category + tax-rate ids used when mirroring a new cash-van item to the ERP. */
  @Column({ name: 'erp_default_category_id', type: 'text', nullable: true })
  erpDefaultCategoryId?: string | null;

  @Column({ name: 'erp_default_tax_rate_id', type: 'text', nullable: true })
  erpDefaultTaxRateId?: string | null;

  // ── AI assistant (multi-provider: Anthropic / OpenAI / Gemini) ────────────
  /** Master switch: when off, the assistant falls back to the env-configured provider (if any). */
  @Column({ name: 'ai_enabled', type: 'boolean', default: false })
  aiEnabled!: boolean;

  /** Which LLM vendor drives the assistant: 'anthropic' | 'openai' | 'gemini'. */
  @Column({ name: 'ai_provider', type: 'text', default: 'anthropic' })
  aiProvider!: string;

  /** Model id (e.g. claude-sonnet-4-6, gpt-4o, gemini-2.5-flash). Null ⇒ provider default. */
  @Column({ name: 'ai_model', type: 'text', nullable: true })
  aiModel?: string | null;

  @Column({ name: 'ai_api_key_encrypted', type: 'text', nullable: true, select: false })
  aiApiKeyEncrypted?: string | null;

  @Column({ name: 'ai_api_key_last4', type: 'text', nullable: true })
  aiApiKeyLast4?: string | null;

  /** Gate: suggestions below this confidence (0–100) are hidden/de-emphasised. */
  @Column({ name: 'ai_confidence_threshold', type: 'integer', default: 75 })
  aiConfidenceThreshold!: number;

  /** Assistant language: 'auto' | 'ar' | 'en' | 'bilingual'. */
  @Column({ name: 'ai_language', type: 'text', default: 'auto' })
  aiLanguage!: string;

  /** Per-capability toggles (chatAssistant, forecast, churn, anomaly, ocr, …). */
  @Column({ name: 'ai_capabilities', type: 'jsonb', default: {} })
  aiCapabilities!: Record<string, boolean>;

  // ── Voucher (receipt) print template ──────────────────────────────────────
  /**
   * Company overrides for the printed voucher template, stored as the delta from
   * BASE_VOUCHER_TEMPLATE (only keys that differ). The resolved template is
   * `{ ...BASE_VOUCHER_TEMPLATE, ...overrides }`. Empty `{}` = pure base.
   */
  @Column({ name: 'voucher_template_overrides', type: 'jsonb', default: {} })
  voucherTemplateOverrides!: Record<string, unknown>;

  /**
   * Master toggle for the tobacco ("smoke") tax feature. OFF (default) ⇒ tobacco
   * items are taxed as normal GST — zero behavior change. ON ⇒ items flagged
   * `is_tobacco_product` use their tobacco tax profile (see docs/SPEC-tobacco-tax.md).
   */
  @Column({ name: 'tobacco_tax_enabled', type: 'boolean', default: false })
  tobaccoTaxEnabled!: boolean;

  /**
   * Program feature: track goods returned as DAMAGED/EXPIRED as a separate
   * (quarantine) inventory instead of re-adding them to sellable van stock, and
   * surface them in the damaged-quantities report, EOD and reconciliation.
   * OFF (default) ⇒ returns behave exactly as before. See
   * docs/SPEC-damaged-expired-returns.md.
   */
  @Column({ name: 'damaged_returns_enabled', type: 'boolean', default: false })
  damagedReturnsEnabled!: boolean;

  /**
   * The ERP's JoFotara auto-submit switch, from GET /organization. Off, no sale
   * ever gets a QR, so the app prints without waiting for one. NULL = not known
   * yet (or an ERP too old to say), which the app treats as on.
   */
  @Column({ name: 'jofotara_auto_submit', type: 'boolean', nullable: true })
  jofotaraAutoSubmit?: boolean | null;

  /** Program feature: salesman target figures and progress include tax. */
  @Column({ name: 'targets_include_tax', type: 'boolean', default: true })
  targetsIncludeTax!: boolean;

  /** Program feature: cash sales count in a salesman's sales figure and progress. */
  @Column({ name: 'targets_sales_include_cash', type: 'boolean', default: true })
  targetsSalesIncludeCash!: boolean;

  /**
   * ERP warehouse code a damaged/expired return is pushed to (instead of the van),
   * so the ERP quarantines the goods. Null → fall back to the van. See
   * docs/SPEC-damaged-expired-returns.md §8b.
   */
  @Column({ name: 'damaged_warehouse_code', type: 'text', nullable: true })
  damagedWarehouseCode?: string | null;

  /**
   * FastReport-style banded voucher layout (the "Voucher Designer" document).
   * Stored whole; null = use DEFAULT_VOUCHER_REPORT. See voucher-report.dto.ts.
   */
  @Column({ name: 'voucher_report', type: 'jsonb', nullable: true })
  voucherReport?: Record<string, unknown> | null;

  // ── Accounting: the three main settlement accounts (ERP GL refs) ───────────
  // Each is an ERP chart-of-accounts id + a code·name snapshot for display/memos.
  // See docs/SPEC-rep-erp-accounts-settlement.md. Set sales === cash-collection to post
  // cash as one combined line, or split them.

  /** Destination for the rep's cash-SALES cash on settle. */
  @Column({ name: 'erp_sales_account_id', type: 'text', nullable: true })
  erpSalesAccountId?: string | null;

  @Column({ name: 'erp_sales_account_code', type: 'text', nullable: true })
  erpSalesAccountCode?: string | null;

  /** Destination for the rep's cash-COLLECTIONS cash on settle. */
  @Column({ name: 'erp_cash_collection_account_id', type: 'text', nullable: true })
  erpCashCollectionAccountId?: string | null;

  @Column({ name: 'erp_cash_collection_account_code', type: 'text', nullable: true })
  erpCashCollectionAccountCode?: string | null;

  /** Destination for the rep's CHEQUE collections on settle (always in full). */
  @Column({ name: 'erp_cheque_collection_account_id', type: 'text', nullable: true })
  erpChequeCollectionAccountId?: string | null;

  @Column({ name: 'erp_cheque_collection_account_code', type: 'text', nullable: true })
  erpChequeCollectionAccountCode?: string | null;

  /**
   * The MAIN STORE a van ORDER is fulfilled from. An order is a request for a
   * voucher drawn from a central depot, NOT the van — so order-item quantities in
   * the app come from here, not the salesman's van. Holds a warehouse `wh_number`.
   * Admin-selectable; when unset, resolution falls back to the ERP default depot.
   */
  @Column({ name: 'main_store_number', type: 'text', nullable: true })
  mainStoreNumber?: string | null;

  /**
   * Google Maps browser key, set from Settings rather than baked into the image.
   *
   * Encrypted at rest like every other stored key, but unlike the JoFotara/ERP/AI
   * secrets this one is MEANT to reach the browser — Maps JS runs client-side, so
   * the value is handed to any signed-in user and is protected by an HTTP-referrer
   * restriction in Google Cloud, not by hiding it. Rotating it here takes effect on
   * the next page load; the env var stays as the fallback for installs that never
   * set one.
   */
  @Column({ name: 'google_maps_api_key_encrypted', type: 'text', nullable: true, select: false })
  googleMapsApiKeyEncrypted?: string | null;

  @Column({ name: 'google_maps_api_key_last4', type: 'text', nullable: true })
  googleMapsApiKeyLast4?: string | null;

  /** Optional Map ID for cloud-styled maps. Not a secret. */
  @Column({ name: 'google_maps_map_id', type: 'text', nullable: true })
  googleMapsMapId?: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  @Column({ name: 'updated_by', type: 'uuid', nullable: true })
  updatedBy?: string | null;
}
