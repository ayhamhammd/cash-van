import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Store-app customers without an account (docs/SPEC-store-app.md §10–§11).
 *
 *  - Each salesman gets his own walk-in customer, "عميل المتجر – <salesman>"
 *    (created on first use, number STORE-APP-<rep code>), instead of one shared
 *    STORE-APP for everybody — so a salesman's cash and statements stay his.
 *  - When an app customer keeps ordering (N orders in D days, or a total of T),
 *    the salesman is told once that it is worth creating them as a customer:
 *    `suggested_at` marks that the suggestion was made. The thresholds live in
 *    app_settings and are edited with the store connection.
 */
export class StoreAppPerOrderSalesman1728790000000 implements MigrationInterface {
  name = 'StoreAppPerOrderSalesman1728790000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS store_suggest_orders integer NOT NULL DEFAULT 3`);
    await q.query(`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS store_suggest_days integer NOT NULL DEFAULT 30`);
    await q.query(`ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS store_suggest_total numeric(14,3) NOT NULL DEFAULT 100`);
    await q.query(`ALTER TABLE store_app_customers ADD COLUMN IF NOT EXISTS suggested_at timestamptz`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE store_app_customers DROP COLUMN IF EXISTS suggested_at`);
    await q.query(`ALTER TABLE app_settings DROP COLUMN IF EXISTS store_suggest_total`);
    await q.query(`ALTER TABLE app_settings DROP COLUMN IF EXISTS store_suggest_days`);
    await q.query(`ALTER TABLE app_settings DROP COLUMN IF EXISTS store_suggest_orders`);
  }
}
