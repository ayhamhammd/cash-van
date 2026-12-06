import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The customers' store app (7StorePlace) connected to VanFlow — see
 * docs/SPEC-store-app.md.
 *
 * - app_settings: the Program features switch, the store backend's address,
 *   and the one shared key both sides sign their calls with (sealed like the
 *   ERP key, because VanFlow also SENDS it when it activates a customer).
 * - customers: when the office switched a customer on for the app, and the
 *   phone the app account answers to.
 * - store_orders: one row per order placed in the app, linked to the ORDER
 *   voucher it became for the customer's salesman. Its own table rather than
 *   columns on voucher_headers: the store's order number, the customer's note
 *   and the prices the customer saw belong to the store order, and a draft
 *   voucher deleted by the office must still answer "cancelled" to the app.
 */
export class StoreApp1728760000000 implements MigrationInterface {
  name = 'StoreApp1728760000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "app_settings"
        ADD COLUMN IF NOT EXISTS "store_app_enabled"     boolean NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "store_base_url"        text,
        ADD COLUMN IF NOT EXISTS "store_key_encrypted"   text,
        ADD COLUMN IF NOT EXISTS "store_key_last4"       text`);
    await q.query(`
      ALTER TABLE "customers"
        ADD COLUMN IF NOT EXISTS "store_app_activated_at" timestamptz,
        ADD COLUMN IF NOT EXISTS "store_app_phone"        text`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "store_orders" (
        "id"                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "store_order_id"      text NOT NULL,
        "store_order_number"  text NOT NULL,
        "customer_number"     text NOT NULL,
        "rep_id"              uuid REFERENCES "reps"("id") ON DELETE SET NULL,
        "voucher_id"          uuid REFERENCES "voucher_headers"("id") ON DELETE SET NULL,
        "voucher_number"      text,
        "total"               numeric(14,3) NOT NULL DEFAULT 0,
        "customer_note"       text,
        "address"             text,
        "lines"               jsonb NOT NULL DEFAULT '[]'::jsonb,
        "cancelled_at"        timestamptz,
        "cancelled_by"        text,
        "cancel_reason"       text,
        "created_at"          timestamptz NOT NULL DEFAULT now(),
        "updated_at"          timestamptz NOT NULL DEFAULT now()
      )`);
    // The store retries a forward it got no answer to: one VanFlow order per store order.
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_store_orders_store_order_id" ON "store_orders" ("store_order_id")`,
    );
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_store_orders_created" ON "store_orders" ("created_at")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_store_orders_rep" ON "store_orders" ("rep_id")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "store_orders"`);
    await q.query(`
      ALTER TABLE "customers"
        DROP COLUMN IF EXISTS "store_app_activated_at",
        DROP COLUMN IF EXISTS "store_app_phone"`);
    await q.query(`
      ALTER TABLE "app_settings"
        DROP COLUMN IF EXISTS "store_app_enabled",
        DROP COLUMN IF EXISTS "store_base_url",
        DROP COLUMN IF EXISTS "store_key_encrypted",
        DROP COLUMN IF EXISTS "store_key_last4"`);
  }
}
