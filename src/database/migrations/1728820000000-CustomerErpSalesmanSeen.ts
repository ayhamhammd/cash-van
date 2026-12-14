import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The salesman the ERP last reported for each customer, so the customer pull
 * can apply CHANGES made in the ERP instead of copying its whole state.
 *
 * Copying state is what this must not do. A link made in VanFlow reaches the
 * ERP only when its push is delivered, and links made before the push existed
 * never reached it at all — on one client 1,102 customers had their salesman in
 * VanFlow and 6 in the ERP. A pull that trusted "the ERP says nobody" would
 * clear those, and a pull racing an undelivered push would put the old salesman
 * back and lose the edit.
 *
 * `erp_salesman_seen_at` is null until the first pull reads this customer, which
 * is how that first pull knows it has no baseline to compare against.
 */
export class CustomerErpSalesmanSeen1728820000000 implements MigrationInterface {
  name = 'CustomerErpSalesmanSeen1728820000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS erp_salesman_code text`);
    await q.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS erp_salesman_seen_at timestamptz`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE customers DROP COLUMN IF EXISTS erp_salesman_seen_at`);
    await q.query(`ALTER TABLE customers DROP COLUMN IF EXISTS erp_salesman_code`);
  }
}
