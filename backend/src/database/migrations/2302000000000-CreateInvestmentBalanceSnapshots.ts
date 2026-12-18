import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateInvestmentBalanceSnapshots2302000000000 implements MigrationInterface {
  name = 'CreateInvestmentBalanceSnapshots2302000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "investment_balance_snapshots" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "investment_id" uuid NOT NULL,
        "investor_id" uuid NOT NULL,
        "trade_deal_id" uuid NOT NULL,
        "sequence_number" integer NOT NULL,
        "entry_type" character varying(32) NOT NULL DEFAULT 'posting',
        "transaction_ref" character varying(255) NOT NULL,
        "stellar_tx_id" character varying(128),
        "delta_amount_usd" numeric(36,7) NOT NULL,
        "delta_tokens" integer NOT NULL,
        "balance_amount_usd" numeric(36,7) NOT NULL,
        "balance_tokens" integer NOT NULL,
        "reversal_of_snapshot_id" uuid,
        "previous_snapshot_hash" character varying(64),
        "snapshot_hash" character varying(64) NOT NULL,
        "reason" text,
        "metadata" jsonb,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_investment_balance_snapshots" PRIMARY KEY ("id"),
        CONSTRAINT "uq_inv_balance_snapshots_tx_ref" UNIQUE ("transaction_ref"),
        CONSTRAINT "uq_inv_balance_snapshots_inv_seq" UNIQUE ("investment_id", "sequence_number")
      );
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_inv_balance_snapshots_investor_created"
        ON "investment_balance_snapshots" ("investor_id", "created_at");
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_inv_balance_snapshots_deal_created"
        ON "investment_balance_snapshots" ("trade_deal_id", "created_at");
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_inv_balance_snapshots_reversal_of"
        ON "investment_balance_snapshots" ("reversal_of_snapshot_id");
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION prevent_investment_balance_snapshot_mutation()
      RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'investment_balance_snapshots is append-only and immutable (attempted %)', TG_OP;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await queryRunner.query(`
      CREATE TRIGGER "trg_investment_balance_snapshots_immutable"
      BEFORE UPDATE OR DELETE ON "investment_balance_snapshots"
      FOR EACH ROW
      EXECUTE FUNCTION prevent_investment_balance_snapshot_mutation();
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TRIGGER IF EXISTS "trg_investment_balance_snapshots_immutable"
        ON "investment_balance_snapshots";
    `);
    await queryRunner.query(`
      DROP FUNCTION IF EXISTS prevent_investment_balance_snapshot_mutation();
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_inv_balance_snapshots_reversal_of";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_inv_balance_snapshots_deal_created";
    `);
    await queryRunner.query(`
      DROP INDEX IF EXISTS "idx_inv_balance_snapshots_investor_created";
    `);
    await queryRunner.query(`
      DROP TABLE IF EXISTS "investment_balance_snapshots";
    `);
  }
}
