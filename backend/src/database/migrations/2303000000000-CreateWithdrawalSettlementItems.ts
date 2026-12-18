import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateWithdrawalSettlementItems2303000000000 implements MigrationInterface {
  name = 'CreateWithdrawalSettlementItems2303000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "withdrawal_settlement_items" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "transaction_id" character varying(128) NOT NULL,
        "batch_id" character varying(128),
        "provider_settlement_id" character varying(255) NOT NULL,
        "status" character varying(32) NOT NULL,
        "requested_units" numeric(36,7) NOT NULL,
        "settled_units" numeric(36,7) NOT NULL,
        "remaining_units" numeric(36,7) NOT NULL,
        "provider_fee_units" numeric(36,7) NOT NULL DEFAULT 0,
        "attempt_number" integer NOT NULL DEFAULT 1,
        "retry_deadline" TIMESTAMP WITH TIME ZONE,
        "failure_reason" text,
        "provider_payload" jsonb,
        "settled_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_withdrawal_settlement_items" PRIMARY KEY ("id"),
        CONSTRAINT "uq_withdrawal_settlement_provider_id" UNIQUE ("provider_settlement_id")
      );
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_withdrawal_settlement_tx"
        ON "withdrawal_settlement_items" ("transaction_id", "created_at");
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_withdrawal_settlement_batch"
        ON "withdrawal_settlement_items" ("batch_id", "status");
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_withdrawal_settlement_status_deadline"
        ON "withdrawal_settlement_items" ("status", "retry_deadline");
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_withdrawal_settlement_status_deadline";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_withdrawal_settlement_batch";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_withdrawal_settlement_tx";
    `);
    await queryRunner.query(`
      DROP TABLE IF EXISTS "withdrawal_settlement_items";
    `);
  }
}
