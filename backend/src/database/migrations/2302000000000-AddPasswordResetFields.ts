import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddPasswordResetFields2302000000000
  implements MigrationInterface
{
  name = 'AddPasswordResetFields2302000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN IF NOT EXISTS "password_reset_token_hash" varchar(64),
        ADD COLUMN IF NOT EXISTS "password_reset_expires_at" timestamptz
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "idx_users_password_reset_token_hash"
      ON "users" ("password_reset_token_hash")
      WHERE "password_reset_token_hash" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_users_password_reset_token_hash"`,
    );
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN IF EXISTS "password_reset_expires_at",
        DROP COLUMN IF EXISTS "password_reset_token_hash"
    `);
  }
}
