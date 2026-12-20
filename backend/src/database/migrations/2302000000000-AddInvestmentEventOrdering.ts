import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds deterministic domain ordering and idempotency columns to
 * `investment_events` so replayed investment transitions always reconstruct
 * the documented state machine in canonical order (#1501).
 */
export class AddInvestmentEventOrdering2302000000000 implements MigrationInterface {
  name = 'AddInvestmentEventOrdering2302000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "investment_events" ADD COLUMN IF NOT EXISTS "sequence_number" INTEGER NOT NULL DEFAULT 0`,
    );
    await queryRunner.query(
      `ALTER TABLE "investment_events" ADD COLUMN IF NOT EXISTS "causation_id" UUID`,
    );
    await queryRunner.query(
      `ALTER TABLE "investment_events" ADD COLUMN IF NOT EXISTS "idempotency_key" VARCHAR(255)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_investment_events_investment_seq" ON "investment_events" ("investment_id", "sequence_number")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_investment_events_idempotency" ON "investment_events" ("investment_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "uq_investment_events_idempotency"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_investment_events_investment_seq"`,
    );
    await queryRunner.query(
      `ALTER TABLE "investment_events" DROP COLUMN IF EXISTS "idempotency_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "investment_events" DROP COLUMN IF EXISTS "causation_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "investment_events" DROP COLUMN IF EXISTS "sequence_number"`,
    );
  }
}
