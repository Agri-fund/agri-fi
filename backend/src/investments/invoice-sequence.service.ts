import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { PinoLogger } from 'nestjs-pino';
import { randomUUID } from 'crypto';
import { InvoiceSequence } from './entities/invoice-sequence.entity';
import { Invoice } from './entities/invoice.entity';

export interface AllocateInvoiceInput {
  paymentDistributionId: string;
  investorId: string;
  tradeDealId: string;
  amountUsd: string;
  platformFeeUsd: string;
  netAmountUsd: string;
  currency?: string;
  environment?: string;
  prefix?: string;
  /**
   * Optional hook executed inside the same atomic allocation transaction.
   * If this hook throws, the transaction rolls back and the sequence counter
   * is NOT incremented (preventing unintentional invoice number gaps).
   */
  beforeCommit?: (invoice: Invoice) => Promise<void> | void;
}

export interface InvoiceSequenceReconciliationReport {
  environment: string;
  prefix: string;
  sequenceLastValue: number;
  tableMaxSequence: number;
  totalInvoices: number;
  drift: number;
  adjusted: boolean;
  gaps: number[];
  status: 'in_sync' | 'reconciled' | 'gaps_detected';
}

const ENV_CODE_MAP: Record<string, string> = {
  production: 'PROD',
  prod: 'PROD',
  staging: 'STAGING',
  stage: 'STAGING',
  development: 'DEV',
  dev: 'DEV',
  test: 'TEST',
};

/**
 * Atomic, environment-scoped invoice sequence allocator (#1497).
 *
 * Uses a row-locked table counter (`invoice_sequences`) inside the same ACID
 * transaction that persists the `invoices` row instead of a non-transactional
 * PostgreSQL `SEQUENCE`. As a result:
 * - Concurrent requests serialize on the `(environment, prefix)` row lock and
 *   cannot produce duplicate invoice numbers.
 * - Uncommitted or rolled-back transactions roll back the counter increment,
 *   preventing accidental gaps.
 * - Issued invoices are never deleted; cancellations transition to `voided`
 *   with a documented reason.
 * - `reconcileSequence` verifies and repairs any drift between
 *   `invoice_sequences.last_value` and `MAX(invoices.sequence_number)`.
 */
@Injectable()
export class InvoiceSequenceService {
  private readonly memorySequences = new Map<string, InvoiceSequence>();
  private readonly memoryInvoices = new Map<string, Invoice>();
  private readonly memoryLocks = new Map<string, Promise<void>>();

  constructor(
    @Optional() private readonly dataSource?: DataSource,
    @Optional() private readonly configService?: ConfigService,
    @Optional() private readonly logger?: PinoLogger,
  ) {
    (this.logger as any)?.setContext?.(InvoiceSequenceService.name);
  }

  resolveEnvironment(override?: string): string {
    const raw =
      override ??
      this.configService?.get<string>('NODE_ENV') ??
      process.env.NODE_ENV ??
      'development';
    const normalized = raw.trim().toLowerCase() || 'development';
    return normalized.replace(/[^a-z0-9_-]/g, '');
  }

  formatInvoiceNumber(
    environment: string,
    prefix: string,
    sequenceNumber: number,
  ): string {
    const envCode =
      ENV_CODE_MAP[environment.toLowerCase()] ??
      environment.toUpperCase().slice(0, 8);
    const padded = String(sequenceNumber).padStart(6, '0');
    return `${prefix.toUpperCase()}-${envCode}-${padded}`;
  }

  private scopeKey(environment: string, prefix: string): string {
    return `${environment}:${prefix}`;
  }

  /**
   * Serializes concurrent in-memory allocations per `(environment, prefix)`
   * when running without a live Postgres DataSource (e.g. unit tests).
   */
  private async withMemoryLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.memoryLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.memoryLocks.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.memoryLocks.get(key) === chained) {
        this.memoryLocks.delete(key);
      }
    }
  }

  /**
   * Atomically allocates (or idempotently retrieves) a unique, gap-free invoice
   * number scoped by `(environment, prefix)`.
   */
  async allocateInvoice(input: AllocateInvoiceInput): Promise<Invoice> {
    const environment = this.resolveEnvironment(input.environment);
    const prefix = (input.prefix ?? 'INV').trim().toUpperCase();

    if (this.dataSource) {
      return this.allocateWithDataSource(this.dataSource, {
        ...input,
        environment,
        prefix,
      });
    }

    return this.allocateInMemory({ ...input, environment, prefix });
  }

  private async allocateWithDataSource(
    dataSource: DataSource,
    input: AllocateInvoiceInput & { environment: string; prefix: string },
  ): Promise<Invoice> {
    return dataSource.transaction(async (manager: EntityManager) => {
      const invoiceRepo = manager.getRepository(Invoice);
      const seqRepo = manager.getRepository(InvoiceSequence);

      // Idempotent check per disbursement inside the transaction
      const existing = await invoiceRepo.findOne({
        where: {
          environment: input.environment,
          paymentDistributionId: input.paymentDistributionId,
        },
      });
      if (existing) {
        return existing;
      }

      // Ensure sequence row exists (idempotent insert-ignore) before acquiring row lock
      await manager.query(
        `INSERT INTO "invoice_sequences" ("environment", "prefix", "last_value")
         VALUES ($1, $2, 0)
         ON CONFLICT ("environment", "prefix") DO NOTHING`,
        [input.environment, input.prefix],
      );

      // Acquire pessimistic row lock on the environment-scoped sequence row
      const seqRow = await seqRepo
        .createQueryBuilder('seq')
        .setLock('pessimistic_write')
        .where('seq.environment = :environment AND seq.prefix = :prefix', {
          environment: input.environment,
          prefix: input.prefix,
        })
        .getOneOrFail();

      const nextValue = Number(seqRow.lastValue) + 1;
      seqRow.lastValue = nextValue;
      await seqRepo.save(seqRow);

      const invoiceNumber = this.formatInvoiceNumber(
        input.environment,
        input.prefix,
        nextValue,
      );

      const invoice = invoiceRepo.create({
        environment: input.environment,
        prefix: input.prefix,
        sequenceNumber: nextValue,
        invoiceNumber,
        paymentDistributionId: input.paymentDistributionId,
        investorId: input.investorId,
        tradeDealId: input.tradeDealId,
        amountUsd: input.amountUsd,
        platformFeeUsd: input.platformFeeUsd,
        netAmountUsd: input.netAmountUsd,
        currency: input.currency ?? 'USD',
        status: 'issued',
        voidReason: null,
        issuedAt: new Date(),
      });

      const saved = await invoiceRepo.save(invoice);

      if (input.beforeCommit) {
        await input.beforeCommit(saved);
      }

      this.logger?.info(
        {
          environment: input.environment,
          prefix: input.prefix,
          sequenceNumber: nextValue,
          invoiceNumber,
          paymentDistributionId: input.paymentDistributionId,
        },
        'Allocated atomic invoice number',
      );

      return saved;
    });
  }

  private async allocateInMemory(
    input: AllocateInvoiceInput & { environment: string; prefix: string },
  ): Promise<Invoice> {
    const key = this.scopeKey(input.environment, input.prefix);
    return this.withMemoryLock(key, async () => {
      // Idempotent check
      for (const inv of this.memoryInvoices.values()) {
        if (
          inv.environment === input.environment &&
          inv.paymentDistributionId === input.paymentDistributionId
        ) {
          return inv;
        }
      }

      const existingSeq = this.memorySequences.get(key);
      const previousLastValue = existingSeq ? Number(existingSeq.lastValue) : 0;
      const nextValue = previousLastValue + 1;
      const now = new Date();

      const seqRecord: InvoiceSequence = existingSeq
        ? { ...existingSeq, lastValue: nextValue, updatedAt: now }
        : {
            id: randomUUID(),
            environment: input.environment,
            prefix: input.prefix,
            lastValue: nextValue,
            createdAt: now,
            updatedAt: now,
          };

      const invoiceNumber = this.formatInvoiceNumber(
        input.environment,
        input.prefix,
        nextValue,
      );

      const invoice: Invoice = {
        id: randomUUID(),
        environment: input.environment,
        prefix: input.prefix,
        sequenceNumber: nextValue,
        invoiceNumber,
        paymentDistributionId: input.paymentDistributionId,
        investorId: input.investorId,
        tradeDealId: input.tradeDealId,
        amountUsd: input.amountUsd,
        platformFeeUsd: input.platformFeeUsd,
        netAmountUsd: input.netAmountUsd,
        currency: input.currency ?? 'USD',
        status: 'issued',
        voidReason: null,
        issuedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      // Stage mutation; roll back both sequence and invoice if beforeCommit throws
      this.memorySequences.set(key, seqRecord);
      this.memoryInvoices.set(invoice.id, invoice);

      try {
        if (input.beforeCommit) {
          await input.beforeCommit(invoice);
        }
      } catch (err) {
        if (existingSeq) {
          this.memorySequences.set(key, existingSeq);
        } else {
          this.memorySequences.delete(key);
        }
        this.memoryInvoices.delete(invoice.id);
        throw err;
      }

      return invoice;
    });
  }

  /**
   * Voids an issued invoice without deleting the row, preserving the contiguous
   * sequence and audit trail per the documented gap policy.
   */
  async voidInvoice(
    invoiceNumber: string,
    reason: string,
    environmentOverride?: string,
  ): Promise<Invoice> {
    if (!reason?.trim()) {
      throw new Error('A documented reason is required to void an invoice.');
    }
    const environment = this.resolveEnvironment(environmentOverride);

    if (this.dataSource) {
      const repo = this.dataSource.getRepository(Invoice);
      const invoice = await repo.findOne({
        where: { environment, invoiceNumber },
      });
      if (!invoice) {
        throw new Error(`Invoice ${invoiceNumber} not found in ${environment}`);
      }
      invoice.status = 'voided';
      invoice.voidReason = reason.trim();
      return repo.save(invoice);
    }

    for (const inv of this.memoryInvoices.values()) {
      if (
        inv.environment === environment &&
        inv.invoiceNumber === invoiceNumber
      ) {
        inv.status = 'voided';
        inv.voidReason = reason.trim();
        inv.updatedAt = new Date();
        return inv;
      }
    }
    throw new Error(`Invoice ${invoiceNumber} not found in ${environment}`);
  }

  /**
   * Reconciles `invoice_sequences.last_value` against the `invoices` table for
   * `(environment, prefix)`:
   * - Detects any missing sequence numbers (gaps) in `1..maxSequence`.
   * - If `sequenceLastValue < tableMaxSequence`, advances the sequence atomically
   *   under lock so future allocations cannot collide with existing invoices.
   */
  async reconcileSequence(
    environmentOverride?: string,
    prefixOverride = 'INV',
  ): Promise<InvoiceSequenceReconciliationReport> {
    const environment = this.resolveEnvironment(environmentOverride);
    const prefix = prefixOverride.trim().toUpperCase();

    if (this.dataSource) {
      return this.dataSource.transaction(async (manager) => {
        const seqRepo = manager.getRepository(InvoiceSequence);
        const invoiceRepo = manager.getRepository(Invoice);

        await manager.query(
          `INSERT INTO "invoice_sequences" ("environment", "prefix", "last_value")
           VALUES ($1, $2, 0)
           ON CONFLICT ("environment", "prefix") DO NOTHING`,
          [environment, prefix],
        );

        const seqRow = await seqRepo
          .createQueryBuilder('seq')
          .setLock('pessimistic_write')
          .where('seq.environment = :environment AND seq.prefix = :prefix', {
            environment,
            prefix,
          })
          .getOneOrFail();

        const invoices = await invoiceRepo.find({
          where: { environment, prefix },
          select: ['sequenceNumber'],
          order: { sequenceNumber: 'ASC' },
        });

        const numbers = invoices.map((i) => Number(i.sequenceNumber));
        const tableMaxSequence =
          numbers.length > 0 ? numbers[numbers.length - 1] : 0;
        const sequenceLastValue = Number(seqRow.lastValue);
        const gaps = this.findGaps(numbers);
        const drift = tableMaxSequence - sequenceLastValue;

        let adjusted = false;
        let finalLastValue = sequenceLastValue;
        if (sequenceLastValue < tableMaxSequence) {
          seqRow.lastValue = tableMaxSequence;
          await seqRepo.save(seqRow);
          finalLastValue = tableMaxSequence;
          adjusted = true;
        }

        return {
          environment,
          prefix,
          sequenceLastValue: finalLastValue,
          tableMaxSequence,
          totalInvoices: numbers.length,
          drift,
          adjusted,
          gaps,
          status:
            gaps.length > 0
              ? 'gaps_detected'
              : adjusted
                ? 'reconciled'
                : 'in_sync',
        };
      });
    }

    const key = this.scopeKey(environment, prefix);
    return this.withMemoryLock(key, async () => {
      const numbers = Array.from(this.memoryInvoices.values())
        .filter((i) => i.environment === environment && i.prefix === prefix)
        .map((i) => Number(i.sequenceNumber))
        .sort((a, b) => a - b);

      const tableMaxSequence =
        numbers.length > 0 ? numbers[numbers.length - 1] : 0;
      const existingSeq = this.memorySequences.get(key);
      const sequenceLastValue = existingSeq ? Number(existingSeq.lastValue) : 0;
      const gaps = this.findGaps(numbers);
      const drift = tableMaxSequence - sequenceLastValue;

      let adjusted = false;
      let finalLastValue = sequenceLastValue;
      if (sequenceLastValue < tableMaxSequence) {
        const now = new Date();
        this.memorySequences.set(key, {
          id: existingSeq?.id ?? randomUUID(),
          environment,
          prefix,
          lastValue: tableMaxSequence,
          createdAt: existingSeq?.createdAt ?? now,
          updatedAt: now,
        });
        finalLastValue = tableMaxSequence;
        adjusted = true;
      }

      return {
        environment,
        prefix,
        sequenceLastValue: finalLastValue,
        tableMaxSequence,
        totalInvoices: numbers.length,
        drift,
        adjusted,
        gaps,
        status:
          gaps.length > 0
            ? 'gaps_detected'
            : adjusted
              ? 'reconciled'
              : 'in_sync',
      };
    });
  }

  private findGaps(sortedSequenceNumbers: number[]): number[] {
    const gaps: number[] = [];
    if (sortedSequenceNumbers.length === 0) return gaps;
    const present = new Set(sortedSequenceNumbers);
    const max = sortedSequenceNumbers[sortedSequenceNumbers.length - 1];
    for (let n = 1; n <= max; n++) {
      if (!present.has(n)) {
        gaps.push(n);
      }
    }
    return gaps;
  }
}
