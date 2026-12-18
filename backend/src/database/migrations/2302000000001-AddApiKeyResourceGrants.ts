import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddApiKeyResourceGrants2302000000001
  implements MigrationInterface
{
  name = 'AddApiKeyResourceGrants2302000000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "api_keys"
      ADD COLUMN IF NOT EXISTS "resource_ids" text NOT NULL DEFAULT ''
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "resource_ids"`,
    );
  }
}
