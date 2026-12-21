import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';

import { ErpIdMap } from '../erp-sync/entities/erp-id-map.entity';
import { ItemCart } from '../items/entities/item-cart.entity';
import { Offer } from '../offers/entities/offer.entity';
import { OffersEngineService } from '../offers/offers-engine.service';
import type { TableEntry } from '../offers/offers.types';
import { SettingsService } from '../settings/settings.service';
import { ItemUnit } from '../units/entities/item-unit.entity';
import type { EvaluateStoreOffersDto } from './dto/store-app.dto';
import { StoreClient } from './store-client';
import { engineCart, splitItemDiscount, toStoreOffer, type StoreCartLine, type StoreOffer } from './store-offer-mapping';

const round3 = (n: number): number => Math.round((Number(n) || 0) * 1000) / 1000;

/** What the store gets back for a cart. Money in JOD. */
export interface StoreOffersQuote {
  lines: Array<{ key: string; itemNumber: string | null; discount: number; offers: Array<{ offerId: string; name: string; discount: number }> }>;
  /** Gift offers the cart earned: how many free pieces, and which items the customer may pick from. */
  gifts: Array<{
    offerId: string;
    name: string;
    qty: number;
    choices: Array<{ itemNumber: string; skuCode: string; erpSkuId: string | null; name: string }>;
    chosen: Array<{ itemNumber: string; qty: number }>;
  }>;
  applied: Array<{ offerId: string; name: string; discount: number }>;
  totalDiscount: number;
}

/**
 * VanFlow's offers for the store app (docs/SPEC-store-app.md §13). VanFlow stays
 * the engine: the store lists the offers, switches each on for the app, and asks
 * here for every cart. App orders always pay cash.
 */
@Injectable()
export class StoreAppOffersService {
  private readonly logger = new Logger(StoreAppOffersService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Offer) private readonly offers: Repository<Offer>,
    private readonly engine: OffersEngineService,
    private readonly settings: SettingsService,
    private readonly store: StoreClient,
  ) {}

  /** Every offer that is not deleted, paused and expired ones included (the store hides those). */
  async list(): Promise<{ items: StoreOffer[]; serverTime: string }> {
    const rows = await this.offers.find({ order: { priority: 'DESC', createdAt: 'ASC' } });
    const numbers = new Set<string>();
    for (const o of rows) {
      for (const n of (o.trigger as { itemNumbers?: string[] })?.itemNumbers ?? []) numbers.add(n);
      const r = o.reward as { kind?: string; giftItems?: string[]; entries?: TableEntry[] };
      for (const n of r?.giftItems ?? []) numbers.add(n);
      for (const e of r?.entries ?? []) numbers.add(e.itemNumber);
    }
    const names = await this.itemNames([...numbers]);
    return {
      items: rows.map((o) => toStoreOffer(o, (n) => names.get(n) ?? n)),
      serverTime: new Date().toISOString(),
    };
  }

  /** The offers that could apply to this customer now (null = a guest: offers for everyone only). */
  async liveFor(customerNumber: string | null): Promise<{ offerIds: string[] }> {
    return { offerIds: await this.engine.liveOfferIds(customerNumber || null) };
  }

  /** Price a store cart with the offers the store switched on. */
  async evaluate(dto: EvaluateStoreOffersDto): Promise<StoreOffersQuote> {
    const empty: StoreOffersQuote = {
      lines: dto.lines.map((l) => ({ key: l.key, itemNumber: null, discount: 0, offers: [] })),
      gifts: [],
      applied: [],
      totalDiscount: 0,
    };
    if (!dto.offerIds.length || !dto.lines.length) return empty;

    const resolved = await this.resolve(dto.lines.map((l) => ({ erpSkuId: l.erpSkuId ?? null, skuCode: l.skuCode })));
    const cart: StoreCartLine[] = [];
    dto.lines.forEach((l, i) => {
      const r = resolved[i];
      if (r) cart.push({ key: l.key, itemNumber: r.itemNumber, unitBaseQty: r.unitBaseQty, quantity: l.quantity, unitPrice: l.unitPrice });
    });
    if (!cart.length) return empty;

    const { lines, unitPriceFilsByItem } = engineCart(cart);
    const result = await this.engine.evaluate(lines, {
      customerNumber: dto.customerNumber || null,
      paymentMethod: 'CASH',
      chosenFreeItems: dto.chosenGifts ?? [],
      onlyOfferIds: dto.offerIds,
      unitPriceFilsByItem,
    });

    // Each item's discount, and each offer's share of it, back onto the store's lines.
    const byKey = new Map(empty.lines.map((l) => [l.key, l]));
    for (const l of cart) byKey.get(l.key)!.itemNumber = l.itemNumber;
    for (const el of result.lines) {
      for (const [key, d] of splitItemDiscount(cart, el.itemNumber, el.lineDiscountFils)) byKey.get(key)!.discount = d;
      for (const ref of el.offers) {
        for (const [key, d] of splitItemDiscount(cart, el.itemNumber, ref.discountFils)) {
          if (d > 0) byKey.get(key)!.offers.push({ offerId: ref.offerId, name: ref.name, discount: d });
        }
      }
    }

    const giftOffers = result.appliedOffers.filter((a) => a.freeItemChoice && a.freeItemChoice.qty > 0);
    const choiceNumbers = [...new Set(giftOffers.flatMap((g) => g.freeItemChoice!.choices))];
    const [names, erpIds] = await Promise.all([this.itemNames(choiceNumbers), this.baseErpIds(choiceNumbers)]);
    const gifts: StoreOffersQuote['gifts'] = giftOffers.map((g) => {
      const chosen = new Map<string, number>();
      for (const f of g.freeItems) chosen.set(f.itemNumber, (chosen.get(f.itemNumber) ?? 0) + f.qty);
      return {
        offerId: g.offerId,
        name: g.name,
        qty: g.freeItemChoice!.qty,
        choices: g.freeItemChoice!.choices
          .filter((n) => names.has(n))
          .map((n) => ({ itemNumber: n, skuCode: n, erpSkuId: erpIds.get(n) ?? null, name: names.get(n)! })),
        chosen: [...chosen].map(([itemNumber, qty]) => ({ itemNumber, qty })),
      };
    });

    const applied = result.appliedOffers
      .filter((a) => !a.freeItemChoice)
      .map((a) => ({ offerId: a.offerId, name: a.name, discount: round3(a.discountFils / 1000) }));
    return {
      lines: [...byKey.values()],
      gifts,
      applied,
      totalDiscount: round3([...byKey.values()].reduce((s, l) => s + l.discount, 0)),
    };
  }

  /** Tell the store at once that the offers changed (it also re-reads them every minute). */
  @OnEvent('offers.changed')
  async onOffersChanged(): Promise<void> {
    try {
      if (!(await this.settings.storeAppEnabled())) return;
      await this.store.offersChanged();
    } catch (e) {
      this.logger.debug(`store not told about the offers change: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  /** Item number → the name the customer reads (Arabic first). */
  private async itemNames(numbers: string[]): Promise<Map<string, string>> {
    if (!numbers.length) return new Map();
    const rows = await this.dataSource
      .getRepository(ItemCart)
      .find({ where: { itemNumber: In(numbers) }, select: { itemNumber: true, name: true, nameAr: true } });
    return new Map(rows.map((r) => [r.itemNumber, r.nameAr || r.name || r.itemNumber]));
  }

  /** Item number → the ERP id of its base SKU (the store matches on it, else on the code). */
  private async baseErpIds(numbers: string[]): Promise<Map<string, string>> {
    if (!numbers.length) return new Map();
    const rows = await this.dataSource
      .getRepository(ErpIdMap)
      .find({ where: { entity: 'item', localId: In(numbers) } });
    const out = new Map<string, string>();
    for (const r of rows) {
      if (r.erpCode === r.localId || !out.has(r.localId)) out.set(r.localId, r.erpId);
    }
    return out;
  }

  /**
   * Store SKUs → VanFlow item and base units per SKU unit. A SKU VanFlow does not
   * know resolves to null: that line simply gets no offer.
   */
  private async resolve(skus: Array<{ erpSkuId: string | null; skuCode: string }>): Promise<Array<{ itemNumber: string; unitBaseQty: number } | null>> {
    const idmap = this.dataSource.getRepository(ErpIdMap);
    const ids = [...new Set(skus.map((s) => s.erpSkuId).filter((x): x is string => !!x))];
    const codes = [...new Set(skus.map((s) => s.skuCode).filter(Boolean))];
    const maps = await idmap.find({
      where: [
        ...(ids.length ? [{ entity: 'item', erpId: In(ids) }] : []),
        ...(codes.length ? [{ entity: 'item', erpCode: In(codes) }] : []),
      ],
    });
    const byId = new Map(maps.map((m) => [m.erpId, m.localId]));
    const byCode = new Map(maps.filter((m) => m.erpCode).map((m) => [m.erpCode!, m.localId]));
    const local = skus.map((s) => (s.erpSkuId ? byId.get(s.erpSkuId) : undefined) ?? byCode.get(s.skuCode) ?? null);
    const items = await this.dataSource.getRepository(ItemCart).find({
      where: { itemNumber: In([...new Set(local.filter((x): x is string => !!x))]) },
      select: { id: true, itemNumber: true },
    });
    const itemByNumber = new Map(items.map((i) => [i.itemNumber, i]));
    const unitCodes = skus
      .map((s, i) => ({ s, item: local[i] ? itemByNumber.get(local[i]!) : undefined }))
      .filter((x) => x.item && x.s.skuCode && x.s.skuCode !== x.item.itemNumber);
    const units = unitCodes.length
      ? await this.dataSource.getRepository(ItemUnit).find({
          where: unitCodes.map((x) => ({ itemId: x.item!.id, erpSkuCode: x.s.skuCode })),
        })
      : [];
    return skus.map((s, i) => {
      const item = local[i] ? itemByNumber.get(local[i]!) : undefined;
      if (!item) return null;
      if (!s.skuCode || s.skuCode === item.itemNumber) return { itemNumber: item.itemNumber, unitBaseQty: 1 };
      const u = units.find((x) => x.itemId === item.id && x.erpSkuCode === s.skuCode);
      return { itemNumber: item.itemNumber, unitBaseQty: u?.qty && u.qty > 0 ? Number(u.qty) : 1 };
    });
  }
}
