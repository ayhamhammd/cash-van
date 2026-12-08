import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A stock request is loaded by the office's TRANSFER, and the salesman's
 * "received the goods" is only his confirmation that he checked them.
 *
 * Adds the `transferred` step's timestamp. Requests already received under the
 * old flow were transferred and confirmed in the same tap, so both times are the
 * receipt time.
 */
export class StockRequestTransferredState1728810000000 implements MigrationInterface {
  name = 'StockRequestTransferredState1728810000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS transferred_at timestamptz`);
    await q.query(
      `UPDATE stock_requests SET transferred_at = received_at
        WHERE transferred_at IS NULL AND transfer_voucher_number IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE stock_requests SET status = 'received', received_at = COALESCE(received_at, transferred_at)
        WHERE status = 'transferred'`,
    );
    await q.query(`ALTER TABLE stock_requests DROP COLUMN IF EXISTS transferred_at`);
  }
}
