import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';

import { randomBytes } from 'crypto';

import { AppSettings, LocationMode, StoreOffersMode, TaxCalcMethod } from './entities/app-settings.entity';
import { UpdateAppSettingsDto } from './dto/update-settings.dto';
import { UpdateAccountingDto } from './dto/update-accounting.dto';
import { UpdateJoFotaraDto } from './dto/update-jofotara.dto';
import { UpdateErpDto } from './dto/update-erp.dto';
import { UpdateAiDto } from './dto/update-ai.dto';
import { UpdateMapsDto } from './dto/update-maps.dto';
import { validateAiApiKey } from './ai-key.util';
import {
  BASE_VOUCHER_TEMPLATE,
  VoucherTemplate,
  VoucherTemplateDto,
} from './dto/voucher-template.dto';
import {
  DEFAULT_VOUCHER_REPORT,
  VoucherReport,
  VoucherReportDto,
} from './dto/voucher-report.dto';
import { decryptSecret, encryptSecret, maskSecret } from '../../common/crypto/secret.util';
import { readStoredSecret } from '../../common/crypto/read-stored-secret';
import { UserContextService } from '../../common/context/user-context.service';
import { UpdateProgramFeaturesDto } from './dto/update-program-features.dto';

const PROGRAM_FEATURE_KEYS = [
  'damagedReturnsEnabled',
  'damagedWarehouseCode',
  'containersEnabled',
  'deliveryEnabled',
  'deliveryIncreaseRequests',
  'deliveryProofRequired',
  'itemTargetsEnabled',
  'storeAppEnabled',
  'targetsIncludeTax',
  'targetsSalesIncludeCash',
] as const;

export interface AppSettingsView {
  companyNumber: string;
  logoUrl: string | null;
  companyNameAr: string;
  companyNameEn: string | null;
  sellerTin: string | null;
  sellerAddress: string | null;
  sellerPhone: string | null;
  sellerCityCode: string | null;
  taxCalcMethod: TaxCalcMethod;
  timezone: string;
  locale: string;
  /** Warehouse wh_number of the main store van orders draw from; null = ERP default depot. */
  mainStoreNumber: string | null;
  aiChatQuota: number;
  aiInferQuota: number;
  tobaccoTaxEnabled: boolean;
  damagedReturnsEnabled: boolean;
  damagedWarehouseCode: string | null;
  /** Returnable containers — the office switch the dashboard reads. */
  containersEnabled: boolean;
  /** Master switch for Delivery & collection; off ⇒ the two below have no effect. */
  deliveryEnabled: boolean;
  /** Item targets per salesman on the targets page. */
  itemTargetsEnabled: boolean;
  /** The customers' store app is connected (docs/SPEC-store-app.md). */
  storeAppEnabled: boolean;
  /** Delivery reps may record increase requests (SPEC-delivery-rep §3.2). */
  deliveryIncreaseRequests: boolean;
  /** A delivery needs photo + signature proof. */
  deliveryProofRequired: boolean;
  /** FLAT customer areas or the TREE of locations. Switched via POST /locations/mode. */
  locationMode: LocationMode;
  targetsIncludeTax: boolean;
  targetsSalesIncludeCash: boolean;
  accounting: {
    /** The three main settlement accounts (ERP GL refs). null = unset. */
    salesAccount: { id: string | null; code: string | null };
    cashCollectionAccount: { id: string | null; code: string | null };
    chequeCollectionAccount: { id: string | null; code: string | null };
  };
  jofotara: {
    clientId: string | null;
    secretLast4: string | null;
    sandbox: boolean;
    isConfigured: boolean;
  };
  erp: {
    enabled: boolean;
    baseUrl: string | null;
    apiKeyLast4: string | null;
    isConfigured: boolean;
    lastSyncAt: Date | null;
    vanStore: string | null;
    directExport: boolean;
  };
  ai: {
    enabled: boolean;
    provider: string;
    model: string | null;
    apiKeyLast4: string | null;
    isConfigured: boolean;
    confidenceThreshold: number;
    language: string;
    capabilities: Record<string, boolean>;
  };
  maps: {
    apiKeyLast4: string | null;
    isConfigured: boolean;
    mapId: string | null;
    /** Where a browser gets its key right now: 'settings' | 'environment' | 'none'. */
    source: 'settings' | 'environment' | 'none';
  };
  updatedAt: Date;
  updatedBy: string | null;
}

export type ErpView = AppSettingsView['erp'];
export type AiView = AppSettingsView['ai'];
export type MapsView = AppSettingsView['maps'];

export interface JoFotaraUpdateView {
  clientId: string;
  secretLast4: string;
  sandbox: boolean;
  updatedAt: Date;
}

@Injectable()
export class SettingsService {
  constructor(
    @InjectRepository(AppSettings)
    private readonly repo: Repository<AppSettings>,
    private readonly userCtx: UserContextService,
    private readonly events: EventEmitter2,
  ) {}

  /** Internal: seller identity for JoFotara `accountingSupplierParty`. */
  async getSellerInfo(): Promise<{
    tin: string | null;
    nameAr: string;
    nameEn: string | null;
    address: string | null;
    phone: string | null;
    cityCode: string | null;
  }> {
    const row = await this.requireRow();
    return {
      tin: row.sellerTin ?? null,
      nameAr: row.companyNameAr,
      nameEn: row.companyNameEn ?? null,
      address: row.sellerAddress ?? null,
      phone: row.sellerPhone ?? null,
      cityCode: row.sellerCityCode ?? null,
    };
  }

  /** Internal: decrypted JoFotara credentials for the ISTD client. */
  async getJoFotaraCredentials(): Promise<{
    clientId: string | null;
    secretKey: string | null;
    sandbox: boolean;
  }> {
    const row = await this.repo
      .createQueryBuilder('s')
      .addSelect('s.jofotaraSecretKeyEncrypted')
      .where('s.id = 1')
      .getOne();
    if (!row) throw new NotFoundException('app_settings row missing — re-run migrations');
    // Undecryptable reads as unset — see readStoredSecret. A restored database
    // carries another install's ciphertext, and crashing the settings screen
    // over it helps nobody.
    const secretKey = readStoredSecret(row.jofotaraSecretKeyEncrypted, 'JoFotara secret key');
    return {
      clientId: row.jofotaraClientId ?? null,
      secretKey,
      sandbox: row.jofotaraSandbox,
    };
  }

  async get(): Promise<AppSettingsView> {
    const row = await this.repo.findOne({ where: { id: 1 } });
    if (!row) throw new NotFoundException('app_settings row missing — re-run migrations');
    return this.toView(row);
  }

  /**
   * Seat-licensing master switch, read straight from the row.
   *
   * Deliberately not routed through the settings VIEW: the view is a projection
   * that changes shape as fields come and go, and a lock must not silently turn
   * itself on or off because a projection was edited.
   */
  /** Sign-in device approval switch; false when there is no settings row yet. */
  async requireDeviceApproval(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, requireDeviceApproval: true },
    });
    return row?.requireDeviceApproval === true;
  }

  /** Not behind the ERP read-only guard: sign-in security is VanFlow's own. */
  async setRequireDeviceApproval(on: boolean): Promise<void> {
    const row = await this.requireRow();
    row.requireDeviceApproval = on;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
  }

  async salesmanActivationEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, salesmanActivationEnabled: true },
    });
    return row?.salesmanActivationEnabled === true;
  }

  /**
   * Program feature: track the empty bucket/crate a product ships in.
   *
   * Read on every container document, so a company that has not switched the
   * feature on cannot accumulate packaging movements through an installed APK
   * that still offers the action.
   */
  /** Item targets switch (Program features). */
  async itemTargetsEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, itemTargetsEnabled: true },
    });
    return row?.itemTargetsEnabled === true;
  }

  /** The customers' store app is connected (Program features, docs/SPEC-store-app.md). */
  async storeAppEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, storeAppEnabled: true },
    });
    return row?.storeAppEnabled === true;
  }

  /** Whose offers price a store-app order (docs/SPEC-store-app.md §8). */
  async storeOffersMode(): Promise<StoreOffersMode> {
    const row = await this.repo.findOne({ where: { id: 1 }, select: { id: true, storeOffersMode: true } });
    const m = row?.storeOffersMode;
    return m === 'vanflow' || m === 'both' ? m : 'store';
  }

  /** The store connection as the settings screen shows it: never the key itself. */
  async getStoreApp(): Promise<StoreAppView> {
    const row = await this.requireRow();
    return storeAppView(row);
  }

  /**
   * Set the store's address and/or issue a new shared key. The key is shown
   * ONCE, in this response, to be pasted into the store's settings; afterwards
   * only its last four characters are.
   */
  /** When an app customer is worth creating as a customer (docs/SPEC-store-app.md §11). */
  async storeSuggestRule(): Promise<{ orders: number; days: number; total: number }> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, storeSuggestOrders: true, storeSuggestDays: true, storeSuggestTotal: true },
    });
    return suggestRuleOf(row);
  }

  async updateStoreApp(dto: {
    baseUrl?: string;
    enabled?: boolean;
    newKey?: boolean;
    offersMode?: StoreOffersMode;
    suggestOrders?: number;
    suggestDays?: number;
    suggestTotal?: number;
  }): Promise<StoreAppView & { key?: string }> {
    const row = await this.requireRow();
    if (dto.baseUrl !== undefined) {
      row.storeBaseUrl = dto.baseUrl.trim().replace(/\/+$/, '') || null;
    }
    if (dto.enabled !== undefined) row.storeAppEnabled = dto.enabled;
    if (dto.offersMode !== undefined) row.storeOffersMode = dto.offersMode;
    if (dto.suggestOrders !== undefined) row.storeSuggestOrders = dto.suggestOrders;
    if (dto.suggestDays !== undefined) row.storeSuggestDays = dto.suggestDays;
    if (dto.suggestTotal !== undefined) row.storeSuggestTotal = dto.suggestTotal.toFixed(3);
    let key: string | undefined;
    if (dto.newKey) {
      key = `vfs_${randomBytes(24).toString('base64url')}`;
      row.storeKeyEncrypted = encryptSecret(key);
      row.storeKeyLast4 = key.slice(-4);
    }
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return key ? { ...storeAppView(row), key } : storeAppView(row);
  }

  /** Internal: the store connection with its key opened, for the integration guard and the store client. */
  async getStoreConfig(): Promise<{ enabled: boolean; baseUrl: string | null; key: string | null }> {
    const row = await this.repo
      .createQueryBuilder('s')
      .addSelect('s.storeKeyEncrypted')
      .where('s.id = 1')
      .getOne();
    return {
      enabled: row?.storeAppEnabled === true,
      baseUrl: row?.storeBaseUrl ?? null,
      key: readStoredSecret(row?.storeKeyEncrypted, 'store app key'),
    };
  }

  /** Delivery & collection master switch (Program features). */
  async deliveryEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, deliveryEnabled: true },
    });
    return row?.deliveryEnabled === true;
  }

  async containersEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, containersEnabled: true },
    });
    return row?.containersEnabled === true;
  }

  /** Written only by LocationTreeService.switchMode, which decides whether the switch is allowed. */
  async setLocationMode(mode: LocationMode): Promise<void> {
    await this.repo.update({ id: 1 }, { locationMode: mode, updatedBy: this.userCtx.getUserId() });
  }

  /** FLAT customer areas, or the TREE of locations. A missing row reads as FLAT. */
  async locationMode(): Promise<LocationMode> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, locationMode: true },
    });
    return row?.locationMode === 'TREE' ? 'TREE' : 'FLAT';
  }

  /**
   * Does the ERP file invoices with JoFotara by itself?
   *
   * Mirrored from the ERP's own switch (GET /organization). Three answers, and
   * the third is why this returns a nullable:
   *
   *   true  → an invoice will get a QR, so waiting for one is worthwhile
   *   false → the ERP never files it, so NO sale will ever have a QR
   *   null  → not known (never pulled, or an ERP too old to say)
   *
   * Null is treated as true by callers, deliberately: a missing QR on an invoice
   * that WAS filed is worse than a receipt that waited a moment for nothing.
   */
  async jofotaraAutoSubmit(): Promise<boolean | null> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, jofotaraAutoSubmit: true },
    });
    return row?.jofotaraAutoSubmit ?? null;
  }

  /** Program feature: route damaged/expired returns to quarantine, not sellable van stock. */
  async damagedReturnsEnabled(): Promise<boolean> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, damagedReturnsEnabled: true },
    });
    return row?.damagedReturnsEnabled === true;
  }

  /**
   * The ERP warehouse code damaged/expired returns push to (instead of the van),
   * or null when the feature is off / unset → the return falls back to the van.
   */
  async damagedReturnWarehouseCode(): Promise<string | null> {
    const row = await this.repo.findOne({
      where: { id: 1 },
      select: { id: true, damagedReturnsEnabled: true, damagedWarehouseCode: true },
    });
    if (!row?.damagedReturnsEnabled) return null;
    const code = row.damagedWarehouseCode?.trim();
    return code ? code : null;
  }

  async update(dto: UpdateAppSettingsDto): Promise<AppSettingsView> {
    const row = await this.requireRow();
    // Main settlement accounts are ERP chart-of-accounts refs (validated ERP-side on post).
    Object.assign(row, dto);
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    // Mirror company name + tax mode to the ERP (ErpSyncService listener; no-op when ERP off).
    this.events.emit('erp.settings.updated', {
      name: row.companyNameEn || row.companyNameAr,
      salesTaxMode: row.taxCalcMethod,
      logoUrl: row.logoUrl ?? null,
      address: row.sellerAddress ?? null,
      phone: row.sellerPhone ?? null,
      taxNumber: row.sellerTin ?? null,
    });
    return this.toView(row);
  }

  /**
   * Set the three main settlement accounts (ERP CoA refs). FlowVan-side config — editable
   * even when the ERP integration is on (unlike the generic company-settings PATCH).
   */
  async updateAccounting(dto: UpdateAccountingDto): Promise<AppSettingsView> {
    const row = await this.requireRow();
    Object.assign(row, dto);
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return this.toView(row);
  }

  /**
   * Apply company name + tax mode pulled FROM the ERP. Writes the row directly
   * (no 'erp.settings.updated' event) so an inbound pull never echoes back out.
   * The Arabic name is only set when currently empty (don't clobber a curated one).
   */
  async applyErpOrg(org: {
    name?: string | null;
    salesTaxMode?: string | null;
    logoUrl?: string | null;
    address?: string | null;
    phone?: string | null;
    taxNumber?: string | null;
    jofotaraAutoSubmit?: boolean | null;
  }): Promise<void> {
    const row = await this.requireRow();
    let changed = false;
    if (org.name) {
      if (row.companyNameEn !== org.name) { row.companyNameEn = org.name; changed = true; }
      if (!row.companyNameAr) { row.companyNameAr = org.name; changed = true; }
    }
    if (org.salesTaxMode === 'EXCLUSIVE' || org.salesTaxMode === 'INCLUSIVE') {
      if (row.taxCalcMethod !== org.salesTaxMode) { row.taxCalcMethod = org.salesTaxMode; changed = true; }
    }
    if (org.logoUrl && row.logoUrl !== org.logoUrl) { row.logoUrl = org.logoUrl; changed = true; }
    if (org.address != null && row.sellerAddress !== org.address) { row.sellerAddress = org.address; changed = true; }
    if (org.phone != null && row.sellerPhone !== org.phone) { row.sellerPhone = org.phone; changed = true; }
    if (org.taxNumber != null && row.sellerTin !== org.taxNumber) { row.sellerTin = org.taxNumber; changed = true; }
    // Only a real answer overwrites: an older ERP omits the field, and that must
    // not erase what a newer one said.
    if (typeof org.jofotaraAutoSubmit === 'boolean' && row.jofotaraAutoSubmit !== org.jofotaraAutoSubmit) {
      row.jofotaraAutoSubmit = org.jofotaraAutoSubmit;
      changed = true;
    }
    if (changed) await this.repo.save(row);
  }

  /**
   * Store an uploaded company logo. The image is kept inline as a base64 data
   * URL on the single settings row, so it survives redeploys without any object
   * storage / writable-disk dependency (deployments use an ephemeral filesystem).
   */
  async setLogo(file: Express.Multer.File): Promise<AppSettingsView> {
    const row = await this.requireRow();
    row.logoUrl = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return this.toView(row);
  }

  async updateJoFotara(dto: UpdateJoFotaraDto): Promise<JoFotaraUpdateView> {
    const row = await this.requireRow();
    row.jofotaraClientId = dto.clientId;
    row.jofotaraSecretKeyEncrypted = encryptSecret(dto.secretKey);
    row.jofotaraSecretLast4 = maskSecret(dto.secretKey).slice(-4);
    if (dto.sandbox !== undefined) row.jofotaraSandbox = dto.sandbox;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);

    return {
      clientId: dto.clientId,
      secretLast4: row.jofotaraSecretLast4,
      sandbox: row.jofotaraSandbox,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Lightweight company profile for the app (any authenticated user) — no secrets,
   * no ERP/JoFotara/AI internals. Includes taxCalcMethod so the app's offline
   * money engine uses the SAME inclusive/exclusive mode as the dashboard.
   */
  async getCompanyInfo(): Promise<{
    companyNameAr: string;
    companyNameEn: string | null;
    sellerTin: string | null;
    sellerAddress: string | null;
    sellerPhone: string | null;
    sellerCityCode: string | null;
    logoUrl: string | null;
    taxCalcMethod: TaxCalcMethod;
    timezone: string;
    locale: string;
    damagedReturnsEnabled: boolean;
    containersEnabled: boolean;
    locationMode: LocationMode;
    jofotaraAutoSubmit: boolean | null;
    hasDeliveryReps: boolean;
    deliveryEnabled: boolean;
    itemTargetsEnabled: boolean;
    storeAppEnabled: boolean;
    deliveryIncreaseRequests: boolean;
    deliveryProofRequired: boolean;
  }> {
    const row = await this.requireRow();
    const hasDeliveryReps = await this.hasDeliveryReps();
    return {
      companyNameAr: row.companyNameAr,
      companyNameEn: row.companyNameEn ?? null,
      sellerTin: row.sellerTin ?? null,
      sellerAddress: row.sellerAddress ?? null,
      sellerPhone: row.sellerPhone ?? null,
      sellerCityCode: row.sellerCityCode ?? null,
      logoUrl: row.logoUrl ?? null,
      taxCalcMethod: row.taxCalcMethod,
      timezone: row.timezone,
      locale: row.locale,
      // Lets the app limit return reasons to damaged/expired when the feature is on.
      damagedReturnsEnabled: row.damagedReturnsEnabled,
      // Half the container gate. Cached on the handset so the actions stay
      // hidden offline too; the rep's own permission is the other half.
      containersEnabled: row.containersEnabled,
      // Which picker and filter the app shows: one row of areas, or governorate › area.
      locationMode: row.locationMode,
      // Whether a sale will get a JoFotara QR at all; null = not known, so the app waits.
      jofotaraAutoSubmit: row.jofotaraAutoSubmit ?? null,
      // Delivery reps (docs/SPEC-delivery-rep.md §4.1). The dashboard shows the
      // Deliveries menu only when a rep can deliver; the app reads the two switches.
      hasDeliveryReps,
      // The master switch; the app may hide its delivery home on it.
      deliveryEnabled: row.deliveryEnabled,
      deliveryIncreaseRequests: row.deliveryIncreaseRequests,
      deliveryProofRequired: row.deliveryProofRequired,
      // Item targets: the app and non-admin dashboards read it here.
      itemTargetsEnabled: row.itemTargetsEnabled,
      // Store app: non-admin dashboards show activation and store orders on it.
      storeAppEnabled: row.storeAppEnabled,
    };
  }

  /** True when any active, undeleted rep is DELIVERY or BOTH. */
  async hasDeliveryReps(): Promise<boolean> {
    const rows: Array<{ has: boolean }> = await this.repo.manager.query(
      `SELECT EXISTS (
         SELECT 1 FROM reps
          WHERE kind IN ('DELIVERY','BOTH') AND is_active AND deleted_at IS NULL
       ) AS has`,
    );
    return rows[0]?.has === true;
  }

  /**
   * Resolved voucher (receipt) v2 template = base DEEP-merged with the company's
   * stored override delta. Always a complete, base-shaped object (legacy/unknown
   * override keys are ignored) so the app/admin never has to merge. Reachable by
   * any authenticated user (the app fetches it).
   */
  async getVoucherTemplate(): Promise<VoucherTemplate> {
    const row = await this.requireRow();
    return deepResolve(BASE_VOUCHER_TEMPLATE, row.voucherTemplateOverrides ?? {}) as VoucherTemplate;
  }

  /**
   * Upsert the v2 voucher template. The DTO arrives complete (ValidationPipe fills
   * defaults), so we persist only the DEEP delta — leaves that differ from
   * BASE_VOUCHER_TEMPLATE — keeping storage minimal and letting a future base
   * change reach uncustomized fields. A `PUT {}` resets to base. Admin only.
   */
  async upsertVoucherTemplate(dto: VoucherTemplateDto): Promise<VoucherTemplate> {
    const row = await this.requireRow();
    const plain = JSON.parse(JSON.stringify(dto)) as Record<string, unknown>;
    const overrides = (deepDiff(BASE_VOUCHER_TEMPLATE as unknown as Record<string, unknown>, plain) ??
      {}) as Record<string, unknown>;
    row.voucherTemplateOverrides = overrides;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return deepResolve(BASE_VOUCHER_TEMPLATE, overrides) as VoucherTemplate;
  }

  /**
   * Resolved banded voucher report (the "Voucher Designer" document). Returns
   * the company's stored layout, or DEFAULT_VOUCHER_REPORT when none is set.
   * Reachable by any authenticated user (the app renders receipts from it).
   */
  async getVoucherReport(): Promise<VoucherReport> {
    const row = await this.requireRow();
    return (row.voucherReport as VoucherReport | null) ?? DEFAULT_VOUCHER_REPORT;
  }

  /** Upsert the whole banded voucher report (validated by the DTO). Admin only. */
  async upsertVoucherReport(dto: VoucherReportDto): Promise<VoucherReport> {
    const row = await this.requireRow();
    row.voucherReport = dto as unknown as Record<string, unknown>;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return dto as unknown as VoucherReport;
  }

  /** Reset the voucher report back to the Jordan default layout. Admin only. */
  async resetVoucherReport(): Promise<VoucherReport> {
    const row = await this.requireRow();
    row.voucherReport = null;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return DEFAULT_VOUCHER_REPORT;
  }

  /**
   * Toggle the tobacco tax feature (a local FlowVan feature flag, independent of
   * ERP-managed data). Deliberately NOT ERP-read-only: FlowVan applies tobacco
   * tax locally (offline sales) even when the ERP owns the profiles. Admin only.
   */
  async updateProgramFeatures(dto: UpdateProgramFeaturesDto): Promise<AppSettingsView> {
    const row = await this.requireRow();
    for (const key of PROGRAM_FEATURE_KEYS) {
      if (dto[key] !== undefined) Object.assign(row, { [key]: dto[key] });
    }
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return this.toView(row);
  }

  async setTobaccoTaxEnabled(enabled: boolean): Promise<{ tobaccoTaxEnabled: boolean }> {
    const row = await this.requireRow();
    row.tobaccoTaxEnabled = enabled;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return { tobaccoTaxEnabled: row.tobaccoTaxEnabled };
  }

  private async requireRow(): Promise<AppSettings> {
    const row = await this.repo.findOne({ where: { id: 1 } });
    if (!row) throw new NotFoundException('app_settings row missing — re-run migrations');
    return row;
  }

  private toView(row: AppSettings): AppSettingsView {
    return {
      companyNumber: row.companyNumber,
      logoUrl: row.logoUrl ?? null,
      companyNameAr: row.companyNameAr,
      companyNameEn: row.companyNameEn ?? null,
      sellerTin: row.sellerTin ?? null,
      sellerAddress: row.sellerAddress ?? null,
      sellerPhone: row.sellerPhone ?? null,
      sellerCityCode: row.sellerCityCode ?? null,
      taxCalcMethod: row.taxCalcMethod,
      timezone: row.timezone,
      locale: row.locale,
      mainStoreNumber: row.mainStoreNumber ?? null,
      aiChatQuota: row.aiChatQuota,
      aiInferQuota: row.aiInferQuota,
      tobaccoTaxEnabled: row.tobaccoTaxEnabled,
      damagedReturnsEnabled: row.damagedReturnsEnabled,
      damagedWarehouseCode: row.damagedWarehouseCode ?? null,
      containersEnabled: row.containersEnabled,
      deliveryEnabled: row.deliveryEnabled,
      deliveryIncreaseRequests: row.deliveryIncreaseRequests,
      deliveryProofRequired: row.deliveryProofRequired,
      itemTargetsEnabled: row.itemTargetsEnabled,
      storeAppEnabled: row.storeAppEnabled,
      locationMode: row.locationMode,
      targetsIncludeTax: row.targetsIncludeTax,
      targetsSalesIncludeCash: row.targetsSalesIncludeCash,
      accounting: {
        salesAccount: { id: row.erpSalesAccountId ?? null, code: row.erpSalesAccountCode ?? null },
        cashCollectionAccount: { id: row.erpCashCollectionAccountId ?? null, code: row.erpCashCollectionAccountCode ?? null },
        chequeCollectionAccount: { id: row.erpChequeCollectionAccountId ?? null, code: row.erpChequeCollectionAccountCode ?? null },
      },
      jofotara: {
        clientId: row.jofotaraClientId ?? null,
        secretLast4: row.jofotaraSecretLast4 ?? null,
        sandbox: row.jofotaraSandbox,
        isConfigured: !!row.jofotaraClientId && !!row.jofotaraSecretLast4,
      },
      erp: {
        enabled: row.erpSyncEnabled,
        baseUrl: row.erpBaseUrl ?? null,
        apiKeyLast4: row.erpApiKeyLast4 ?? null,
        isConfigured: !!row.erpBaseUrl && !!row.erpApiKeyLast4,
        lastSyncAt: row.erpLastSyncAt ?? null,
        vanStore: row.erpVanStore ?? null,
        directExport: row.erpDirectExport ?? true,
      },
      ai: {
        enabled: row.aiEnabled,
        provider: row.aiProvider ?? 'anthropic',
        model: row.aiModel ?? null,
        apiKeyLast4: row.aiApiKeyLast4 ?? null,
        isConfigured: !!row.aiApiKeyLast4,
        confidenceThreshold: row.aiConfidenceThreshold ?? 75,
        language: row.aiLanguage ?? 'auto',
        capabilities: row.aiCapabilities ?? {},
      },
      maps: this.mapsSection(row),
      updatedAt: row.updatedAt,
      updatedBy: row.updatedBy ?? null,
    };
  }

  /**
   * `source` answers the question an admin actually has when a map is blank:
   * where would a browser get its key right now. A stored key wins, otherwise
   * the server environment, otherwise nothing is configured anywhere.
   */
  private mapsSection(row: AppSettings): MapsView {
    const hasStored = !!row.googleMapsApiKeyLast4;
    return {
      apiKeyLast4: row.googleMapsApiKeyLast4 ?? null,
      isConfigured: hasStored,
      mapId: row.googleMapsMapId ?? null,
      source: hasStored ? 'settings' : process.env.GOOGLE_MAPS_API_KEY ? 'environment' : 'none',
    };
  }

  /** Set or rotate the browser key. An empty string clears it back to the env fallback. */
  async updateMaps(dto: UpdateMapsDto): Promise<MapsView> {
    const row = await this.requireRow();
    if (dto.apiKey !== undefined) {
      const key = dto.apiKey.trim();
      if (key) {
        row.googleMapsApiKeyEncrypted = encryptSecret(key);
        row.googleMapsApiKeyLast4 = maskSecret(key).slice(-4);
      } else {
        // A deliberate clear, not "unchanged" — the admin is handing the
        // decision back to the server environment.
        row.googleMapsApiKeyEncrypted = null;
        row.googleMapsApiKeyLast4 = null;
      }
    }
    if (dto.mapId !== undefined) row.googleMapsMapId = dto.mapId.trim() || null;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return this.mapsSection(row);
  }

  /**
   * What the browser actually loads Maps with — returned in the clear, unlike
   * every other stored key here, because Maps JS runs in the browser and cannot
   * use a key it never receives. The control that matters for this key is the
   * HTTP-referrer restriction on it in Google Cloud, not secrecy in transit to
   * a signed-in user.
   *
   * Falls back to the server environment, so an install that never opens
   * Settings keeps behaving exactly as it did before.
   */
  async mapsRuntime(): Promise<{ googleMapsApiKey: string; googleMapsMapId: string }> {
    const row = await this.repo
      .createQueryBuilder('s')
      .addSelect('s.googleMapsApiKeyEncrypted')
      .where('s.id = 1')
      .getOne();
    const stored = readStoredSecret(row?.googleMapsApiKeyEncrypted, 'Google Maps API key');
    return {
      googleMapsApiKey: stored || process.env.GOOGLE_MAPS_API_KEY || '',
      googleMapsMapId: row?.googleMapsMapId || process.env.GOOGLE_MAPS_MAP_ID || '',
    };
  }

  /** Set the ERP toggle + connection. The API key is encrypted; omit it to keep the current one. */
  async updateErp(dto: UpdateErpDto): Promise<ErpView> {
    const row = await this.requireRow();
    row.erpSyncEnabled = dto.enabled;
    if (dto.baseUrl !== undefined) {
      // Store the ORIGIN only — the HTTP client appends `/api/v1/...` itself, so
      // strip a pasted `/api/v1` (or `/api`) suffix and any trailing slash.
      row.erpBaseUrl =
        dto.baseUrl
          .trim()
          .replace(/\/+$/, '')
          .replace(/\/api(\/v\d+)?$/i, '') || null;
    }
    if (dto.apiKey) {
      row.erpApiKeyEncrypted = encryptSecret(dto.apiKey);
      row.erpApiKeyLast4 = maskSecret(dto.apiKey).slice(-4);
    }
    if (dto.vanStore !== undefined) row.erpVanStore = dto.vanStore.trim() || null;
    if (dto.defaultCategoryId !== undefined)
      row.erpDefaultCategoryId = dto.defaultCategoryId.trim() || null;
    if (dto.defaultTaxRateId !== undefined)
      row.erpDefaultTaxRateId = dto.defaultTaxRateId.trim() || null;
    if (dto.directExport !== undefined) row.erpDirectExport = dto.directExport;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    // On (re)connect, immediately pull company info from the ERP organization —
    // don't wait for the 60s sync cycle. ErpSyncService listens. (erpApiKeyEncrypted
    // is select:false so it's absent here; erpApiKeyLast4 signals a key is set.)
    if (row.erpSyncEnabled && row.erpBaseUrl && (dto.apiKey || row.erpApiKeyLast4)) {
      this.events.emit('erp.connected');
    }
    return {
      enabled: row.erpSyncEnabled,
      baseUrl: row.erpBaseUrl ?? null,
      apiKeyLast4: row.erpApiKeyLast4 ?? null,
      isConfigured: !!row.erpBaseUrl && !!row.erpApiKeyLast4,
      lastSyncAt: row.erpLastSyncAt ?? null,
      vanStore: row.erpVanStore ?? null,
      directExport: row.erpDirectExport ?? true,
    };
  }

  /** Internal: decrypted ERP connection for the sync engine. */
  async getErpConfig(): Promise<{
    enabled: boolean;
    baseUrl: string | null;
    apiKey: string | null;
    vanStore: string | null;
    defaultCategoryId: string | null;
    defaultTaxRateId: string | null;
    directExport: boolean;
  }> {
    const row = await this.repo
      .createQueryBuilder('s')
      .addSelect('s.erpApiKeyEncrypted')
      .where('s.id = 1')
      .getOne();
    if (!row) throw new NotFoundException('app_settings row missing — re-run migrations');
    return {
      enabled: row.erpSyncEnabled,
      baseUrl: row.erpBaseUrl ?? null,
      // A stored key that cannot be decrypted reads as NO key, not as a crash.
      //
      // The secret is sealed with JOFOTARA_KMS_KEY (or a key derived from
      // JWT_SECRET), so a database restored onto another machine carries
      // ciphertext this server cannot open — AES-GCM fails its auth tag and
      // throws. That happens on every restore of a customer database onto dev,
      // and it used to surface as a bare 500 from `POST /settings/erp/test`,
      // which tells whoever is looking nothing at all. Reported as "no key
      // configured" instead, which is both true here and actionable: re-enter it.
      apiKey: readStoredSecret(row.erpApiKeyEncrypted, 'ERP API key'),
      vanStore: row.erpVanStore ?? null,
      defaultCategoryId: row.erpDefaultCategoryId ?? null,
      defaultTaxRateId: row.erpDefaultTaxRateId ?? null,
      directExport: row.erpDirectExport ?? true,
    };
  }

  /** Set the AI provider + toggle. The API key is encrypted; omit it to keep the current one. */
  async updateAi(dto: UpdateAiDto): Promise<AiView> {
    const row = await this.requireRow();
    row.aiEnabled = dto.enabled;
    if (dto.provider !== undefined) row.aiProvider = dto.provider;
    if (dto.model !== undefined) row.aiModel = dto.model.trim() || null;
    if (dto.apiKey) {
      // Catch an obviously-wrong key here, where the admin can still see what
      // they pasted — otherwise it surfaces as a vendor 401 mid-chat.
      const problem = validateAiApiKey(dto.provider ?? row.aiProvider ?? undefined, dto.apiKey);
      if (problem) throw new BadRequestException(problem);
      row.aiApiKeyEncrypted = encryptSecret(dto.apiKey);
      row.aiApiKeyLast4 = maskSecret(dto.apiKey).slice(-4);
    }
    if (dto.confidenceThreshold !== undefined)
      row.aiConfidenceThreshold = dto.confidenceThreshold;
    if (dto.language !== undefined) row.aiLanguage = dto.language;
    if (dto.capabilities !== undefined) row.aiCapabilities = dto.capabilities;
    row.updatedBy = this.userCtx.getUserId();
    await this.repo.save(row);
    return {
      enabled: row.aiEnabled,
      provider: row.aiProvider ?? 'anthropic',
      model: row.aiModel ?? null,
      apiKeyLast4: row.aiApiKeyLast4 ?? null,
      isConfigured: !!row.aiApiKeyLast4,
      confidenceThreshold: row.aiConfidenceThreshold ?? 75,
      language: row.aiLanguage ?? 'auto',
      capabilities: row.aiCapabilities ?? {},
    };
  }

  /** Internal: decrypted AI provider + key for the assistant. Null key ⇒ not set here. */
  async getAiConfig(): Promise<{
    enabled: boolean;
    provider: string;
    model: string | null;
    apiKey: string | null;
    confidenceThreshold: number;
    language: string;
    capabilities: Record<string, boolean>;
  }> {
    const row = await this.repo
      .createQueryBuilder('s')
      .addSelect('s.aiApiKeyEncrypted')
      .where('s.id = 1')
      .getOne();
    if (!row) throw new NotFoundException('app_settings row missing — re-run migrations');
    return {
      enabled: row.aiEnabled,
      provider: row.aiProvider ?? 'anthropic',
      model: row.aiModel ?? null,
      apiKey: readStoredSecret(row.aiApiKeyEncrypted, 'AI API key'),
      confidenceThreshold: row.aiConfidenceThreshold ?? 75,
      language: row.aiLanguage ?? 'auto',
      capabilities: row.aiCapabilities ?? {},
    };
  }

  /** Probe the ERP with the stored credentials (health + a 1-row catalog read). */
  async testErp(): Promise<{ ok: boolean; message: string }> {
    const cfg = await this.getErpConfig();
    if (!cfg.baseUrl || !cfg.apiKey) {
      return { ok: false, message: 'ERP base URL or API key not configured' };
    }
    const base = cfg.baseUrl.replace(/\/+$/, '');
    try {
      const health = await fetch(`${base}/api/v1/health`, {
        signal: AbortSignal.timeout(8000),
      });
      if (!health.ok) {
        return { ok: false, message: `Health check failed (HTTP ${health.status})` };
      }
      const skus = await fetch(`${base}/api/v1/skus?pageSize=1`, {
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (skus.status === 401 || skus.status === 403) {
        return { ok: false, message: 'API key rejected by the ERP (check key/scopes)' };
      }
      if (!skus.ok) {
        return { ok: false, message: `Catalog read failed (HTTP ${skus.status})` };
      }
      return { ok: true, message: 'Connected to the ERP successfully' };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : 'ERP unreachable' };
    }
  }
}

/* ───────────────────────── deep merge / diff (voucher template v2) ─────────── */

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Resolve `base` ⊕ `overrides`, emitting ONLY base-shaped keys (legacy/unknown
 * override keys are dropped) so the GET payload always matches the current
 * schema. Arrays and scalars are taken from the override when present.
 */
function deepResolve<T>(base: T, overrides: unknown): T {
  if (isPlainObject(base)) {
    const ov = isPlainObject(overrides) ? overrides : {};
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(base)) {
      out[key] = key in ov ? deepResolve((base as Record<string, unknown>)[key], ov[key]) : (base as Record<string, unknown>)[key];
    }
    return out as T;
  }
  return (overrides === undefined ? base : (overrides as T));
}

/**
 * Deep delta of `value` vs `base` — returns only the leaves that differ (arrays
 * and scalars compared by value), or `undefined` when identical. Used to store a
 * minimal override so future base changes reach uncustomized fields.
 */
function deepDiff(base: Record<string, unknown>, value: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    const b = base[key];
    const v = value[key];
    if (isPlainObject(b) && isPlainObject(v)) {
      const d = deepDiff(b, v);
      if (d !== undefined) out[key] = d;
    } else if (JSON.stringify(b) !== JSON.stringify(v) && v !== undefined) {
      out[key] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export interface StoreAppView {
  enabled: boolean;
  baseUrl: string | null;
  keyLast4: string | null;
  isConfigured: boolean;
  offersMode: StoreOffersMode;
  /** Suggest creating an app customer after N orders in D days, or a total of T JOD (§11). */
  suggest: { orders: number; days: number; total: number };
}

function suggestRuleOf(row: Pick<AppSettings, 'storeSuggestOrders' | 'storeSuggestDays' | 'storeSuggestTotal'> | null) {
  return {
    orders: row?.storeSuggestOrders ?? 3,
    days: row?.storeSuggestDays || 30,
    total: row?.storeSuggestTotal != null ? Number(row.storeSuggestTotal) : 100,
  };
}

function storeAppView(row: AppSettings): StoreAppView {
  return {
    enabled: row.storeAppEnabled === true,
    baseUrl: row.storeBaseUrl ?? null,
    keyLast4: row.storeKeyLast4 ?? null,
    isConfigured: !!row.storeBaseUrl && !!row.storeKeyLast4,
    offersMode: row.storeOffersMode === 'vanflow' || row.storeOffersMode === 'both' ? row.storeOffersMode : 'store',
    suggest: suggestRuleOf(row),
  };
}
