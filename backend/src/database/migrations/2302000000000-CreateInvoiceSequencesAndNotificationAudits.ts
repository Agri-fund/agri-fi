import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateInvoiceSequencesAndNotificationAudits2302000000000 implements MigrationInterface {
  name = 'CreateInvoiceSequencesAndNotificationAudits2302000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "invoice_sequences" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "environment" character varying(32) NOT NULL,
        "prefix" character varying(32) NOT NULL DEFAULT 'INV',
        "last_value" bigint NOT NULL DEFAULT 0,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_invoice_sequences_id" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_invoice_sequences_env_prefix"
      ON "invoice_sequences" ("environment", "prefix")
    `);

    await queryRunner.query(`
      CREATE TABLE "invoices" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "environment" character varying(32) NOT NULL,
        "prefix" character varying(32) NOT NULL DEFAULT 'INV',
        "sequence_number" bigint NOT NULL,
        "invoice_number" character varying(64) NOT NULL,
        "payment_distribution_id" uuid NOT NULL,
        "investor_id" uuid NOT NULL,
        "trade_deal_id" uuid NOT NULL,
        "amount_usd" numeric(18,2) NOT NULL,
        "platform_fee_usd" numeric(18,2) NOT NULL DEFAULT 0,
        "net_amount_usd" numeric(18,2) NOT NULL,
        "currency" character varying(10) NOT NULL DEFAULT 'USD',
        "status" character varying(24) NOT NULL DEFAULT 'issued',
        "void_reason" text,
        "issued_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_invoices_id" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_invoices_env_number"
      ON "invoices" ("environment", "invoice_number")
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_invoices_env_prefix_seq"
      ON "invoices" ("environment", "prefix", "sequence_number")
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_invoices_env_payment_dist"
      ON "invoices" ("environment", "payment_distribution_id")
    `);

    await queryRunner.query(`
      CREATE TABLE "notification_delivery_audits" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "deduplication_key" character varying(160) NOT NULL,
        "channel" character varying(32) NOT NULL,
        "recipient" character varying(320) NOT NULL,
        "event_type" character varying(120) NOT NULL,
        "provider_idempotency_key" character varying(160) NOT NULL,
        "status" character varying(24) NOT NULL DEFAULT 'pending',
        "attempt_count" integer NOT NULL DEFAULT 1,
        "suppressed_count" integer NOT NULL DEFAULT 0,
        "last_error" text,
        "delivered_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_notification_delivery_audits_id" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX "UQ_notification_delivery_audits_deduplication_key"
      ON "notification_delivery_audits" ("deduplication_key")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "UQ_notification_delivery_audits_deduplication_key"`,
    );
    await queryRunner.query(`DROP TABLE "notification_delivery_audits"`);
    await queryRunner.query(`DROP INDEX "UQ_invoices_env_payment_dist"`);
    await queryRunner.query(`DROP INDEX "UQ_invoices_env_prefix_seq"`);
    await queryRunner.query(`DROP INDEX "UQ_invoices_env_number"`);
    await queryRunner.query(`DROP TABLE "invoices"`);
    await queryRunner.query(`DROP INDEX "UQ_invoice_sequences_env_prefix"`);
    await queryRunner.query(`DROP TABLE "invoice_sequences"`);
  }
}
