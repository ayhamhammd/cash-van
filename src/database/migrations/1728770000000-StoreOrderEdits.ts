import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Store app, phase 3 (docs/SPEC-store-app.md §8):
 *
 * - app_settings.store_offers_mode: whose offers price a store order —
 *   'store' (the store's discounts, as before), 'vanflow' (VanFlow's offers
 *   instead) or 'both' (the store's discounts, then VanFlow's on top).
 * - store_orders: the salesman may edit an order before he confirms it, and a
 *   sale may differ from the order. Either way VanFlow pushes the new lines to
 *   the store, so the customer's app shows what will actually arrive; the push
 *   is queued here and retried until the store takes it.
 */
export class StoreOrderEdits1728770000000 implements MigrationInterface {
  name = 'StoreOrderEdits1728770000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "app_settings"
        ADD COLUMN IF NOT EXISTS "store_offers_mode" text NOT NULL DEFAULT 'store'`);
    await q.query(`
      ALTER TABLE "store_orders"
        ADD COLUMN IF NOT EXISTS "edited_at"           timestamptz,
        ADD COLUMN IF NOT EXISTS "edit_count"          integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "push_pending"        boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "push_reason"         text,
        ADD COLUMN IF NOT EXISTS "push_attempts"       integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS "push_error"          text,
        ADD COLUMN IF NOT EXISTS "pushed_at"           timestamptz,
        ADD COLUMN IF NOT EXISTS "sale_voucher_number" text`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "idx_store_orders_push_pending" ON "store_orders" ("push_pending") WHERE "push_pending"`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "idx_store_orders_push_pending"`);
    await q.query(`
      ALTER TABLE "store_orders"
        DROP COLUMN IF EXISTS "sale_voucher_number",
        DROP COLUMN IF EXISTS "pushed_at",
        DROP COLUMN IF EXISTS "push_error",
        DROP COLUMN IF EXISTS "push_attempts",
        DROP COLUMN IF EXISTS "push_reason",
        DROP COLUMN IF EXISTS "push_pending",
        DROP COLUMN IF EXISTS "edit_count",
        DROP COLUMN IF EXISTS "edited_at"`);
    await q.query(`ALTER TABLE "app_settings" DROP COLUMN IF EXISTS "store_offers_mode"`);
  }
}
