import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Store-app customers VanFlow does not know yet (docs/SPEC-store-app.md §10).
 *
 * A customer who signed up in the store app on their own, matched no VanFlow
 * customer by phone, and picked a salesman. Their orders reach that salesman
 * under the shared "عميل المتجر" customer until he creates them as a real
 * customer — prefilled from this row — and the store account is linked to it.
 */
export class StoreAppCustomers1728780000000 implements MigrationInterface {
  name = 'StoreAppCustomers1728780000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS store_app_customers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        store_user_id text NOT NULL,
        name text NOT NULL,
        phone text NOT NULL,
        address text,
        city text,
        latitude numeric(10,7),
        longitude numeric(10,7),
        rep_id uuid REFERENCES reps(id) ON DELETE SET NULL,
        customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
        converted_at timestamptz,
        converted_by uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_store_app_customers_user ON store_app_customers (store_user_id)`);
    await q.query(`CREATE INDEX IF NOT EXISTS idx_store_app_customers_rep ON store_app_customers (rep_id) WHERE converted_at IS NULL`);
    await q.query(`ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS app_customer_id uuid REFERENCES store_app_customers(id) ON DELETE SET NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE store_orders DROP COLUMN IF EXISTS app_customer_id`);
    await q.query(`DROP TABLE IF EXISTS store_app_customers`);
  }
}
