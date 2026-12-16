import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { SettingsService } from '../settings/settings.service';

/** One special price the store app shows a linked customer instead of the list price (docs/SPEC-store-app.md §12). */
export interface StoreCustomerPrice {
  /** The ERP SKU code (a unit's ERP SKU, or the item number for the base unit). */
  skuCode: string;
  /** The ERP SKU id when the item is mapped, else null (the store then matches on skuCode). */
  erpSkuId: string | null;
  /** JOD, on the organisation's tax basis (`taxBasis`) — the same basis as the ERP's list prices. */
  unitPrice: number;
  /** customer_price = the customer's own price; price_list = their assigned price list. */
  source: 'customer_price' | 'price_list';
}

export interface PriceRow {
  skuCode: string;
  erpSkuId: string | null;
  fils: number;
  source: StoreCustomerPrice['source'];
}

/**
 * The customer's own prices win over their price list (the order PricingService.quote uses); a later row for
 * the same SKU never replaces an earlier one of the same source.
 */
export function mergeCustomerPrices(customerRows: PriceRow[], listRows: PriceRow[]): StoreCustomerPrice[] {
  const out = new Map<string, StoreCustomerPrice>();
  for (const r of [...customerRows, ...listRows]) {
    const key = r.skuCode.trim();
    if (!key || !(r.fils > 0) || out.has(key)) continue;
    out.set(key, { skuCode: key, erpSkuId: r.erpSkuId, unitPrice: Math.round(r.fils) / 1000, source: r.source });
  }
  return [...out.values()];
}

@Injectable()
export class StoreAppPricesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The special prices of a customer linked to the store app: their customer_prices rows (per unit SKU), then
   * their active price list's quantity-1 tier valid today (per item = the base unit). Items without one keep
   * the ERP list price in the app.
   */
  async forCustomer(customerNumber: string): Promise<{ taxBasis: 'INCLUSIVE' | 'EXCLUSIVE'; items: StoreCustomerPrice[] }> {
    const [c]: Array<{ id: string; price_list_id: string | null }> = await this.dataSource.query(
      `SELECT id, price_list_id FROM customers WHERE customer_number = $1 AND store_app_activated_at IS NOT NULL LIMIT 1`,
      [customerNumber],
    );
    if (!c) {
      throw new NotFoundException({ code: 'CUSTOMER_NOT_ON_APP', message: `Customer ${customerNumber} is not on the store app.` });
    }
    const customerRows: Array<{ sku: string; erp_id: string | null; fils: string }> = await this.dataSource.query(
      `SELECT cp.erp_sku AS sku, m.erp_id, cp.unit_price AS fils
         FROM customer_prices cp
         LEFT JOIN erp_id_map m ON m.entity = 'item' AND m.erp_code = cp.erp_sku
        WHERE cp.customer_id = $1 AND cp.deleted_at IS NULL AND cp.erp_sku IS NOT NULL
        ORDER BY cp.updated_at DESC`,
      [c.id],
    );
    const listRows: Array<{ sku: string; erp_id: string | null; fils: string }> = c.price_list_id
      ? await this.dataSource.query(
          `SELECT DISTINCT ON (pli.item_id) ic.item_number AS sku, m.erp_id, pli.unit_price AS fils
             FROM price_list_items pli
             JOIN price_lists pl ON pl.id = pli.price_list_id AND pl.is_active AND pl.deleted_at IS NULL
             JOIN item_cart ic ON ic.id = pli.item_id AND ic.deleted_at IS NULL
             LEFT JOIN erp_id_map m ON m.entity = 'item' AND m.erp_code = ic.item_number
            WHERE pli.price_list_id = $1 AND pli.deleted_at IS NULL AND pli.is_active
              AND COALESCE(pli.min_qty, 0) <= 1
              AND (pli.start_date IS NULL OR pli.start_date <= now())
              AND (pli.end_date IS NULL OR pli.end_date >= now())
            ORDER BY pli.item_id, COALESCE(pli.min_qty, 0) DESC, pli.updated_at DESC`,
          [c.price_list_id],
        )
      : [];
    const s = await this.settings.get();
    const row = (source: PriceRow['source']) => (r: { sku: string; erp_id: string | null; fils: string }): PriceRow => ({
      skuCode: r.sku,
      erpSkuId: r.erp_id,
      fils: Number(r.fils),
      source,
    });
    return {
      taxBasis: s.taxCalcMethod === 'EXCLUSIVE' ? 'EXCLUSIVE' : 'INCLUSIVE',
      items: mergeCustomerPrices(customerRows.map(row('customer_price')), listRows.map(row('price_list'))),
    };
  }
}
