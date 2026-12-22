import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Per-rep requirement: no sale or return is printed until its JoFotara QR is
 * back from the ERP. Off for everyone by default, like require_location — see
 * User.requireTaxQrToPrint for why.
 */
export class RequireTaxQrToPrint1728830000000 implements MigrationInterface {
  name = 'RequireTaxQrToPrint1728830000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "require_tax_qr_to_print" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "require_tax_qr_to_print"`);
  }
}
