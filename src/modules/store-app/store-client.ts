import { BadGatewayException, BadRequestException, Injectable, Logger } from '@nestjs/common';

import { SettingsService } from '../settings/settings.service';
import { STORE_KEY_HEADER } from './store-integration.guard';
import type { StoreOrderLineOut } from './store-order-mapping';

const TIMEOUT_MS = 15_000;

/** What the store answers when VanFlow switches a customer on. */
export interface StoreActivation {
  userId: string;
  /** Set when the store generated the password (none was given): shown to the office once. */
  temporaryPassword?: string | null;
  created: boolean;
}

/**
 * VanFlow's calls INTO the store backend (docs/SPEC-store-app.md §3): activate
 * or deactivate a customer's app account, and the connection test. Same key
 * and header the store uses to call VanFlow.
 */
@Injectable()
export class StoreClient {
  private readonly logger = new Logger(StoreClient.name);

  constructor(private readonly settings: SettingsService) {}

  async ping(): Promise<{ ok: boolean; message: string; storeName?: string }> {
    try {
      const res = await this.call<{ ok?: boolean; storeName?: string }>('GET', '/integration/vanflow/ping');
      return { ok: true, message: 'Connected', storeName: res.storeName };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  activate(body: {
    customerNumber: string;
    erpCustomerId: string | null;
    erpCustomerCode: string | null;
    name: string;
    phone: string;
    password?: string;
    salesman?: { code: string; name: string; phone: string | null } | null;
  }): Promise<StoreActivation> {
    return this.call<StoreActivation>('POST', '/integration/vanflow/customers/activate', body);
  }

  deactivate(customerNumber: string): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>('POST', '/integration/vanflow/customers/deactivate', { customerNumber });
  }

  /**
   * The order's lines changed in VanFlow — the salesman edited it, VanFlow's
   * offers priced it, or he sold something different from the cart. The store
   * replaces the order's lines and total so the customer sees what will arrive.
   */
  updateOrderLines(
    storeOrderId: string,
    body: {
      reason: 'offers' | 'edited' | 'delivered';
      voucherNumber: string | null;
      lines: StoreOrderLineOut[];
      /** Header-level discount (VanFlow invoice offers), JOD. */
      invoiceDiscount: number;
      /** What the customer pays for the goods, JOD (lines − discounts), before the store's own fees. */
      total: number;
    },
  ): Promise<{ ok: boolean; revision?: number }> {
    return this.call('POST', `/integration/vanflow/orders/${encodeURIComponent(storeOrderId)}/lines`, body);
  }

  /** VanFlow's offers changed: the store re-reads GET integration/store/offers at once. */
  offersChanged(): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>('POST', '/integration/vanflow/offers/changed', {});
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const cfg = await this.settings.getStoreConfig();
    if (!cfg.baseUrl || !cfg.key) {
      throw new BadRequestException({
        code: 'STORE_NOT_CONFIGURED',
        message: 'Set the store address and issue a key in Settings → Program features → Store app.',
      });
    }
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}${path}`, {
        method,
        headers: {
          [STORE_KEY_HEADER]: cfg.key,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      this.logger.warn(`store ${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`);
      throw new BadGatewayException({ code: 'STORE_UNREACHABLE', message: 'The store backend did not answer.' });
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      // The store's errors are { statusCode, message } with one localized string.
      const message =
        json && typeof json === 'object' && typeof (json as { message?: unknown }).message === 'string'
          ? (json as { message: string }).message
          : `Store answered ${res.status}`;
      if (res.status >= 400 && res.status < 500) {
        throw new BadRequestException({ code: 'STORE_REFUSED', message, status: res.status });
      }
      throw new BadGatewayException({ code: 'STORE_ERROR', message, status: res.status });
    }
    return json as T;
  }
}
