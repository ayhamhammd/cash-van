import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';

import { SettingsService } from '../settings/settings.service';

/** The header both sides put their shared key in. */
export const STORE_KEY_HEADER = 'x-integration-key';

/** Constant-time comparison that does not leak the key's length. */
export function sameKey(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Lets the store backend in (docs/SPEC-store-app.md): the routes it guards are
 * @Public() — no user JWT — and answer only to the shared key from
 * Settings → Program features → Store app, and only while that switch is on.
 */
@Injectable()
export class StoreIntegrationGuard implements CanActivate {
  constructor(private readonly settings: SettingsService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request>();
    const given = req.headers[STORE_KEY_HEADER];
    const cfg = await this.settings.getStoreConfig();
    if (!cfg.enabled) {
      throw new ForbiddenException({ code: 'FEATURE_DISABLED', message: 'The store app is switched off in VanFlow.' });
    }
    if (!cfg.key || typeof given !== 'string' || !given || !sameKey(given, cfg.key)) {
      throw new UnauthorizedException({ code: 'BAD_INTEGRATION_KEY', message: 'Invalid integration key.' });
    }
    return true;
  }
}
