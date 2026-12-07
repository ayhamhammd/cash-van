import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Where a store order is delivered, as a GPS point (docs/SPEC-store-app.md §12).
 *
 * The app takes the phone's position on the order confirmation screen, so the
 * salesman navigates to the door the order came from — not to the customer's
 * address on file, which for a walk-in or an app customer means nothing.
 */
export class StoreOrderDeliveryLocation1728800000000 implements MigrationInterface {
  name = 'StoreOrderDeliveryLocation1728800000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_latitude numeric(10,7)`);
    await q.query(`ALTER TABLE store_orders ADD COLUMN IF NOT EXISTS delivery_longitude numeric(10,7)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE store_orders DROP COLUMN IF EXISTS delivery_longitude`);
    await q.query(`ALTER TABLE store_orders DROP COLUMN IF EXISTS delivery_latitude`);
  }
}
