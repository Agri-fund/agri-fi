import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';

export { TaxReportFormat } from './dto/tax-report-query.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import {
  PutObjectCommand,
  GetObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createReadStream, createWriteStream, promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { once } from 'events';
import type { Readable, Writable } from 'stream';
// `export =` typings and no esModuleInterop: a default import is undefined at runtime.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import PDFDocument = require('pdfkit');
import { Investment, InvestmentStatus } from './entities/investment.entity';
import { User } from '../auth/entities/user.entity';
import { QueueService } from '../queue/queue.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import {
  applyTenantIsolation,
  assertTargetWithinScope,
  recordReportQueryTelemetry,
  ReportScope,
} from '../common/reporting/tenant-report-scope';

/** Queue routing key consumed by TaxStatementConsumer (#1298). */
export const TAX_STATEMENT_GENERATE = 'tax-statement.generate';

/** Portfolios with more confirmed investments than this are generated in the background. */
export const DEFAULT_TAX_STATEMENT_ASYNC_THRESHOLD = 500;

/** Download link validity for emailed statements (24 h). */
const STATEMENT_LINK_TTL_SECONDS = 24 * 60 * 60;

/** Default number of rows fetched per bounded database batch during streaming exports (#1500). */
export const DEFAULT_EXPORT_BATCH_SIZE = 250;

/** Default TTL in seconds for temporary download objects created by streaming exports (#1500). */
export const DEFAULT_EXPORT_TEMP_TTL_SECONDS = 15 * 60;

export class ExportAbortedError extends Error {
  constructor(message = 'Financial export was aborted.') {
    super(message);
    this.name = 'ExportAbortedError';
  }
}

export type ExportJobState =
  'pending' | 'streaming' | 'completed' | 'failed' | 'aborted' | 'expired';

export interface ExportJobStatus {
  exportId: string;
  investorId: string;
  year: number;
  format: 'csv' | 'pdf';
  status: ExportJobState;
  rowsProcessed: number;
  totalRows: number;
  batchesProcessed: number;
  progressPercent: number;
  bytesWritten: number;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
  error: string | null;
}

interface InternalExportJob extends ExportJobStatus {
  tempFilePath: string | null;
  abortController: AbortController;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

export interface StreamExportOptions {
  batchSize?: number;
  signal?: AbortSignal;
  scope?: ReportScope;
  onProgress?: (progress: {
    rowsProcessed: number;
    totalRows: number;
    batchesProcessed: number;
    progressPercent: number;
  }) => void;
}

export interface TaxStatementRow {
  investmentId: string;
  dealId: string;
  dealName: string;
  date: string;
  tokenQuantity: number;
  investedUsd: number;
  returnedUsd: number;
  feesUsd: number;
  netUsd: number;
  /** `income` = realised gain on the deal, `capital_loss` = principal not recovered. */
  category: 'income' | 'capital_loss' | 'capital_return';
}

export interface TaxStatementTotals {
  tokenQuantity: number;
  investedUsd: number;
  returnedUsd: number;
  feesUsd: number;
  incomeUsd: number;
  capitalLossUsd: number;
  netUsd: number;
}

export interface TaxStatementData {
  year: number;
  investorId: string;
  investorName: string;
  rows: TaxStatementRow[];
  totals: TaxStatementTotals;
  generatedAt: string;
  disclaimer: string;
}

export type TaxStatementResult =
  | { queued: false; pdf: Buffer; filename: string }
  | { queued: true; year: number };

export interface TaxStatementJobPayload {
  investorId: string;
  year: number;
}

export interface TaxReportRow {
  dealName: string;
  investedAmount: string;
  returnReceived: string;
  netGainLoss: string;
  feesUsd: string;
  currency: string;
  closedAt: string;
}

export interface TaxReportData {
  year: number;
  investorId: string;
  rows: TaxReportRow[];
  totals: { currency: string; netGainLoss: number }[];
  generatedAt: string;
  disclaimer: string;
}

const TAX_REPORT_DISCLAIMER =
  'This report is provided for informational purposes only and does not constitute professional tax advice. Consult a qualified tax advisor.';

const TAX_STATEMENT_DISCLAIMER =
  'This statement is provided for informational purposes only and does not constitute professional tax advice. Consult a qualified tax advisor.';

@Injectable()
export class TaxReportService implements OnModuleDestroy {
  private readonly logger = new Logger(TaxReportService.name);
  private s3?: S3Client;
  private readonly exportJobs = new Map<string, InternalExportJob>();
  private readonly exportTempDir = join(tmpdir(), 'agrifund-financial-exports');

  constructor(
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly queueService: QueueService,
    private readonly notificationsService: NotificationsService,
    private readonly config: ConfigService,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    for (const job of this.exportJobs.values()) {
      if (job.expiryTimer) {
        clearTimeout(job.expiryTimer);
        job.expiryTimer = null;
      }
      if (job.tempFilePath) {
        await this.safeUnlink(job.tempFilePath);
        job.tempFilePath = null;
      }
    }
    this.exportJobs.clear();
  }

  async buildReportData(
    investorId: string,
    year: number,
    scope?: ReportScope,
  ): Promise<TaxReportData> {
    const startedAt = Date.now();
    try {
      if (scope) {
        assertTargetWithinScope(scope, { ownerId: investorId });
      }

      const rows: TaxReportRow[] = [];
      let totalNetGainLoss = 0;

      for await (const batch of this.iterateInvestmentBatches(
        investorId,
        year,
        { scope },
      )) {
        for (const inv of batch) {
          const row = this.mapToTaxReportRow(inv);
          rows.push(row);
          totalNetGainLoss += parseFloat(row.netGainLoss);
        }
      }

      const result: TaxReportData = {
        year,
        investorId,
        rows,
        totals: [{ currency: 'USD', netGainLoss: totalNetGainLoss }],
        generatedAt: new Date().toISOString(),
        disclaimer: TAX_REPORT_DISCLAIMER,
      };

      if (scope) {
        await recordReportQueryTelemetry(
          {
            reportType: 'tax_report',
            scope,
            durationMs: Date.now() - startedAt,
            rowCount: rows.length,
            status: 'ok',
          },
          this.auditService,
        );
      }

      return result;
    } catch (err: any) {
      if (scope) {
        await recordReportQueryTelemetry(
          {
            reportType: 'tax_report',
            scope,
            durationMs: Date.now() - startedAt,
            status: 'rejected',
            reason: err?.message,
          },
          this.auditService,
        );
      }
      throw err;
    }
  }

  toCsv(report: TaxReportData): string {
    const headers = [
      'Deal Name',
      'Invested Amount (USD)',
      'Return Received (USD)',
      'Net Gain/Loss (USD)',
      'Fees (USD)',
      'Currency',
      'Closed At',
    ];
    const lines = [headers.join(',')];

    for (const row of report.rows) {
      lines.push(this.formatCsvRow(row));
    }

    for (const total of report.totals) {
      lines.push(
        `"TOTAL (${total.currency})",,,${total.netGainLoss.toFixed(2)},,${total.currency},`,
      );
    }

    lines.push('');
    lines.push(`"${report.disclaimer}"`);
    return lines.join('\r\n');
  }

  // ── Bounded-batch streaming exports (#1500) ──────────────────────────────

  /**
   * Streams confirmed investments for an investor/year in bounded database
   * batches so large datasets never materialize entirely in memory.
   */
  async *iterateInvestmentBatches(
    investorId: string,
    year: number,
    options: Pick<StreamExportOptions, 'batchSize' | 'signal' | 'scope'> = {},
  ): AsyncGenerator<Investment[], void, void> {
    if (options.scope) {
      assertTargetWithinScope(options.scope, { ownerId: investorId });
    }

    const batchSize = this.resolveBatchSize(options.batchSize);
    let offset = 0;

    while (true) {
      if (options.signal?.aborted) {
        throw new ExportAbortedError();
      }

      const qb = this.confirmedInvestmentsQuery(investorId, year, options.scope)
        .leftJoinAndSelect('inv.tradeDeal', 'deal')
        .orderBy('inv.createdAt', 'ASC');

      if (typeof qb.skip === 'function' && typeof qb.take === 'function') {
        qb.skip(offset).take(batchSize);
      }

      const batch = await qb.getMany();
      if (options.signal?.aborted) {
        throw new ExportAbortedError();
      }
      if (batch.length === 0) {
        break;
      }

      yield batch;

      // Support legacy unit-test mocks that do not implement skip/take pagination.
      if (
        typeof qb.skip !== 'function' ||
        typeof qb.take !== 'function' ||
        batch.length < batchSize
      ) {
        break;
      }

      offset += batch.length;
    }
  }

  /**
   * Streams a CSV tax report directly into a Node.js Writable stream through
   * bounded database batches with backpressure handling and O(1) memory totals.
   */
  async streamCsvToWritable(
    investorId: string,
    year: number,
    writable: Writable,
    options: StreamExportOptions = {},
  ): Promise<{
    rowsProcessed: number;
    batchesProcessed: number;
    bytesWritten: number;
  }> {
    const startedAt = Date.now();
    if (options.scope) {
      assertTargetWithinScope(options.scope, { ownerId: investorId });
    }

    const totalRows = await this.confirmedInvestmentsQuery(
      investorId,
      year,
      options.scope,
    ).getCount();

    let rowsProcessed = 0;
    let batchesProcessed = 0;
    let bytesWritten = 0;
    let totalNetGainLoss = 0;

    const writeChunk = async (chunk: string) => {
      if (options.signal?.aborted || writable.destroyed) {
        throw new ExportAbortedError();
      }
      bytesWritten += Buffer.byteLength(chunk, 'utf8');
      if (!writable.write(chunk)) {
        await once(writable, 'drain');
      }
    };

    const headers = [
      'Deal Name',
      'Invested Amount (USD)',
      'Return Received (USD)',
      'Net Gain/Loss (USD)',
      'Fees (USD)',
      'Currency',
      'Closed At',
    ];
    await writeChunk('\uFEFF' + headers.join(',') + '\r\n');

    for await (const batch of this.iterateInvestmentBatches(
      investorId,
      year,
      options,
    )) {
      batchesProcessed += 1;
      const lines: string[] = [];
      for (const inv of batch) {
        const row = this.mapToTaxReportRow(inv);
        totalNetGainLoss += parseFloat(row.netGainLoss);
        lines.push(this.formatCsvRow(row));
        rowsProcessed += 1;
      }
      await writeChunk(lines.join('\r\n') + '\r\n');

      const progressPercent =
        totalRows > 0
          ? Math.min(100, Math.round((rowsProcessed / totalRows) * 100))
          : 100;
      options.onProgress?.({
        rowsProcessed,
        totalRows,
        batchesProcessed,
        progressPercent,
      });
    }

    await writeChunk(
      `"TOTAL (USD)",,,${totalNetGainLoss.toFixed(2)},,USD,\r\n\r\n"${TAX_REPORT_DISCLAIMER}"`,
    );

    if (options.scope) {
      await recordReportQueryTelemetry(
        {
          reportType: 'tax_report_csv_stream',
          scope: options.scope,
          durationMs: Date.now() - startedAt,
          rowCount: rowsProcessed,
          status: 'ok',
        },
        this.auditService,
      );
    }

    return { rowsProcessed, batchesProcessed, bytesWritten };
  }

  /**
   * Streams a PDF tax statement directly into a Writable stream using PDFKit
   * through bounded database batches, avoiding buffering all rows or the entire
   * PDF in application memory.
   */
  async streamPdfToWritable(
    investorId: string,
    year: number,
    writable: Writable,
    options: StreamExportOptions = {},
  ): Promise<{
    rowsProcessed: number;
    batchesProcessed: number;
    bytesWritten: number;
  }> {
    const startedAt = Date.now();
    if (options.scope) {
      assertTargetWithinScope(options.scope, { ownerId: investorId });
    }

    const investor = await this.userRepo.findOne({ where: { id: investorId } });
    if (!investor) {
      throw new NotFoundException(`Investor ${investorId} not found.`);
    }

    const totalRows = await this.confirmedInvestmentsQuery(
      investorId,
      year,
      options.scope,
    ).getCount();

    const investorName =
      investor.companyDetails?.companyName?.trim() || investor.email;

    const doc = new PDFDocument({ margin: 50, size: 'A4' });
    let bytesWritten = 0;
    let rowsProcessed = 0;
    let batchesProcessed = 0;

    const streamCompletion = new Promise<void>((resolve, reject) => {
      doc.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
      });
      doc.on('error', reject);
      writable.on('error', reject);
      writable.on('finish', resolve);
    });

    doc.pipe(writable);

    const usd = (n: number) =>
      `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const left = doc.page.margins.left;
    const width =
      doc.page.width - doc.page.margins.left - doc.page.margins.right;

    doc
      .fontSize(20)
      .text('Agri-Fi Investment Tax Statement', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(12).text(`Tax year: ${year}`, { align: 'center' });
    doc.moveDown();

    doc.fontSize(10);
    doc.text(`Investor: ${investorName}`);
    doc.text(`Investor ID: ${investorId}`);
    doc.text(`Generated: ${new Date().toISOString()}`);
    doc.moveDown();

    doc.fontSize(12).text('Investments', { underline: true });
    doc.moveDown(0.3);

    const cols = [
      { label: 'Date', w: 0.12 },
      { label: 'Deal ID', w: 0.26 },
      { label: 'Tokens', w: 0.1 },
      { label: 'Invested', w: 0.13 },
      { label: 'Returned', w: 0.13 },
      { label: 'Net', w: 0.13 },
      { label: 'Type', w: 0.13 },
    ];
    const drawRow = (cells: string[], bold = false) => {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 20) {
        doc.addPage();
      }
      const y = doc.y;
      let x = left;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
      cols.forEach((c, i) => {
        doc.text(cells[i], x, y, {
          width: c.w * width - 4,
          lineBreak: false,
        });
        x += c.w * width;
      });
      doc.y = y + 14;
      doc.x = left;
    };

    drawRow(
      cols.map((c) => c.label),
      true,
    );

    const typeLabel = {
      income: 'Income',
      capital_loss: 'Capital loss',
      capital_return: 'Capital return',
    } as const;

    const totals: TaxStatementTotals = {
      tokenQuantity: 0,
      investedUsd: 0,
      returnedUsd: 0,
      feesUsd: 0,
      incomeUsd: 0,
      capitalLossUsd: 0,
      netUsd: 0,
    };

    try {
      for await (const batch of this.iterateInvestmentBatches(
        investorId,
        year,
        options,
      )) {
        batchesProcessed += 1;
        for (const inv of batch) {
          if (options.signal?.aborted || writable.destroyed) {
            throw new ExportAbortedError();
          }
          const r = this.mapToTaxStatementRow(inv);
          totals.tokenQuantity += r.tokenQuantity;
          totals.investedUsd += r.investedUsd;
          totals.returnedUsd += r.returnedUsd;
          totals.feesUsd += r.feesUsd;
          totals.netUsd += r.netUsd;
          if (r.category === 'income') totals.incomeUsd += r.netUsd;
          if (r.category === 'capital_loss') totals.capitalLossUsd += -r.netUsd;

          drawRow([
            r.date,
            r.dealId,
            String(r.tokenQuantity),
            usd(r.investedUsd),
            usd(r.returnedUsd),
            usd(r.netUsd),
            typeLabel[r.category],
          ]);
          rowsProcessed += 1;
        }

        const progressPercent =
          totalRows > 0
            ? Math.min(100, Math.round((rowsProcessed / totalRows) * 100))
            : 100;
        options.onProgress?.({
          rowsProcessed,
          totalRows,
          batchesProcessed,
          progressPercent,
        });
      }

      if (rowsProcessed === 0) {
        doc
          .font('Helvetica')
          .fontSize(9)
          .text('No confirmed investments in this tax year.', left, doc.y);
      }

      doc.moveDown();
      doc.fontSize(12).text('Summary', { underline: true });
      doc.fontSize(10);
      doc.text(`Total invested: ${usd(totals.investedUsd)}`);
      doc.text(`Total returned: ${usd(totals.returnedUsd)}`);
      doc.text(`Fees paid: ${usd(totals.feesUsd)}`);
      doc.text(`Token quantity: ${totals.tokenQuantity}`);
      doc.text(`Income (realised gain on deals): ${usd(totals.incomeUsd)}`);
      doc.text(
        `Capital loss (principal not recovered): ${usd(totals.capitalLossUsd)}`,
      );
      doc.text(`Net gain / (loss): ${usd(totals.netUsd)}`);
      doc.moveDown();
      doc
        .font('Helvetica-Oblique')
        .fontSize(8)
        .text(TAX_STATEMENT_DISCLAIMER, left, doc.y, { width });

      doc.end();
      await streamCompletion;
    } catch (err) {
      doc.unpipe(writable);
      if (
        typeof (doc as unknown as { destroy?: () => void }).destroy ===
        'function'
      ) {
        (doc as unknown as { destroy: () => void }).destroy();
      } else {
        doc.end();
      }
      if (!writable.destroyed) {
        writable.destroy();
      }
      // Prevent unhandled rejection on streamCompletion when aborted/failed
      streamCompletion.catch(() => undefined);
      throw err;
    }

    if (options.scope) {
      await recordReportQueryTelemetry(
        {
          reportType: 'tax_statement_pdf_stream',
          scope: options.scope,
          durationMs: Date.now() - startedAt,
          rowCount: rowsProcessed,
          status: 'ok',
        },
        this.auditService,
      );
    }

    return { rowsProcessed, batchesProcessed, bytesWritten };
  }

  /**
   * Streams a large financial export (CSV or PDF) into a temporary expiring
   * download file with observable progress, failure states, and guaranteed
   * cleanup on abort or expiration (#1500).
   */
  async createTemporaryStreamingExport(
    investorId: string,
    year: number,
    format: 'csv' | 'pdf',
    options: StreamExportOptions & { ttlSeconds?: number } = {},
  ): Promise<ExportJobStatus> {
    if (options.scope) {
      assertTargetWithinScope(options.scope, { ownerId: investorId });
    }

    await fs.mkdir(this.exportTempDir, { recursive: true });

    const exportId = randomUUID();
    const ttlSeconds = Math.max(
      1,
      options.ttlSeconds ?? DEFAULT_EXPORT_TEMP_TTL_SECONDS,
    );
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + ttlSeconds * 1000);
    const tempFilePath = join(this.exportTempDir, `${exportId}.${format}`);
    const abortController = new AbortController();

    if (options.signal) {
      if (options.signal.aborted) {
        abortController.abort();
      } else {
        options.signal.addEventListener(
          'abort',
          () => abortController.abort(),
          { once: true },
        );
      }
    }

    const totalRows = await this.confirmedInvestmentsQuery(
      investorId,
      year,
      options.scope,
    ).getCount();

    const job: InternalExportJob = {
      exportId,
      investorId,
      year,
      format,
      status: 'streaming',
      rowsProcessed: 0,
      totalRows,
      batchesProcessed: 0,
      progressPercent: 0,
      bytesWritten: 0,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      completedAt: null,
      error: null,
      tempFilePath,
      abortController,
      expiryTimer: null,
    };
    this.exportJobs.set(exportId, job);

    const fileStream = createWriteStream(tempFilePath);
    const onProgress = (p: {
      rowsProcessed: number;
      totalRows: number;
      batchesProcessed: number;
      progressPercent: number;
    }) => {
      job.rowsProcessed = p.rowsProcessed;
      job.totalRows = p.totalRows;
      job.batchesProcessed = p.batchesProcessed;
      job.progressPercent = p.progressPercent;
      options.onProgress?.(p);
    };

    try {
      const streamOpts: StreamExportOptions = {
        ...options,
        signal: abortController.signal,
        onProgress,
      };

      const stats =
        format === 'csv'
          ? await this.streamCsvToWritable(
              investorId,
              year,
              fileStream,
              streamOpts,
            )
          : await this.streamPdfToWritable(
              investorId,
              year,
              fileStream,
              streamOpts,
            );

      if (format === 'csv') {
        fileStream.end();
        await once(fileStream, 'finish');
      }

      job.status = 'completed';
      job.rowsProcessed = stats.rowsProcessed;
      job.batchesProcessed = stats.batchesProcessed;
      job.bytesWritten = stats.bytesWritten;
      job.progressPercent = 100;
      job.completedAt = new Date().toISOString();

      job.expiryTimer = setTimeout(() => {
        void this.expireExportJob(exportId);
      }, ttlSeconds * 1000);
      job.expiryTimer.unref?.();

      return this.toPublicJobStatus(job);
    } catch (err: any) {
      if (!fileStream.destroyed) {
        fileStream.destroy();
      }
      await this.safeUnlink(tempFilePath);
      job.tempFilePath = null;

      if (err instanceof ExportAbortedError || abortController.signal.aborted) {
        job.status = 'aborted';
        job.error = err?.message ?? 'Export aborted';
      } else {
        job.status = 'failed';
        job.error = err?.message ?? 'Export failed';
      }
      job.completedAt = new Date().toISOString();
      throw err;
    }
  }

  /** Returns the observable progress/failure status of a streaming export job. */
  getExportStatus(
    exportId: string,
    requesterId?: string,
    requesterRole?: string,
  ): ExportJobStatus {
    const job = this.exportJobs.get(exportId);
    if (!job) {
      throw new NotFoundException(`Export job ${exportId} not found.`);
    }
    if (
      requesterId &&
      requesterRole !== 'admin' &&
      job.investorId !== requesterId
    ) {
      throw new ForbiddenException(
        'Only the export owner or an admin can inspect export status.',
      );
    }
    if (
      job.status === 'completed' &&
      Date.now() >= new Date(job.expiresAt).getTime()
    ) {
      void this.expireExportJob(exportId);
      job.status = 'expired';
    }
    return this.toPublicJobStatus(job);
  }

  /** Opens a readable stream to a completed, non-expired temporary download object. */
  openExportDownloadStream(
    exportId: string,
    requesterId?: string,
    requesterRole?: string,
  ): { stream: Readable; status: ExportJobStatus } {
    const status = this.getExportStatus(exportId, requesterId, requesterRole);
    const job = this.exportJobs.get(exportId)!;
    if (status.status !== 'completed' || !job.tempFilePath) {
      throw new NotFoundException(
        `Export ${exportId} is not available for download (status: ${status.status}).`,
      );
    }
    return {
      stream: createReadStream(job.tempFilePath),
      status,
    };
  }

  /** Aborts an active export or cleans up a completed export's temporary file. */
  async abortExport(
    exportId: string,
    requesterId?: string,
    requesterRole?: string,
  ): Promise<ExportJobStatus> {
    const job = this.exportJobs.get(exportId);
    if (!job) {
      throw new NotFoundException(`Export job ${exportId} not found.`);
    }
    if (
      requesterId &&
      requesterRole !== 'admin' &&
      job.investorId !== requesterId
    ) {
      throw new ForbiddenException(
        'Only the export owner or an admin can abort an export.',
      );
    }

    job.abortController.abort();
    if (job.expiryTimer) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
    }
    if (job.tempFilePath) {
      await this.safeUnlink(job.tempFilePath);
      job.tempFilePath = null;
    }
    job.status = 'aborted';
    job.completedAt = new Date().toISOString();
    return this.toPublicJobStatus(job);
  }

  /** Sweeps and deletes any expired temporary export files. */
  async cleanupExpiredExports(nowMs = Date.now()): Promise<number> {
    let cleaned = 0;
    for (const [exportId, job] of this.exportJobs.entries()) {
      if (
        job.status === 'completed' &&
        nowMs >= new Date(job.expiresAt).getTime()
      ) {
        await this.expireExportJob(exportId);
        cleaned += 1;
      }
    }
    return cleaned;
  }

  /** Exposes the temporary file path for testing cleanup/expiration invariants. */
  getExportTempFilePath(exportId: string): string | null {
    return this.exportJobs.get(exportId)?.tempFilePath ?? null;
  }

  // ── PDF tax statement (#1298) ──────────────────────────────────────────────

  private confirmedInvestmentsQuery(
    investorId: string,
    year: number,
    scope?: ReportScope,
  ) {
    const start = new Date(`${year}-01-01T00:00:00Z`);
    const end = new Date(`${year + 1}-01-01T00:00:00Z`);
    const qb = this.investmentRepo
      .createQueryBuilder('inv')
      .where('inv.investorId = :investorId', { investorId })
      .andWhere('inv.status = :status', { status: InvestmentStatus.CONFIRMED })
      .andWhere('inv.createdAt >= :start', { start })
      .andWhere('inv.createdAt < :end', { end });

    if (scope && scope.kind === 'tenant') {
      if (typeof qb.innerJoin === 'function') {
        qb.innerJoin('inv.investor', 'investor');
      }
      applyTenantIsolation(qb, scope, {
        tenantColumn: 'investor.company_id',
        ownerColumn: 'inv.investorId',
      });
    }

    return qb;
  }

  private get asyncThreshold(): number {
    return Number(
      this.config.get<number>(
        'TAX_STATEMENT_ASYNC_THRESHOLD',
        DEFAULT_TAX_STATEMENT_ASYNC_THRESHOLD,
      ),
    );
  }

  /**
   * Build the structured data for the PDF: investor, deal IDs, token
   * quantities, USD amounts and the income / capital breakdown.
   */
  async buildStatementData(
    investorId: string,
    year: number,
    scope?: ReportScope,
  ): Promise<TaxStatementData> {
    const startedAt = Date.now();
    if (scope) {
      assertTargetWithinScope(scope, { ownerId: investorId });
    }

    const investor = await this.userRepo.findOne({ where: { id: investorId } });
    if (!investor) {
      throw new NotFoundException(`Investor ${investorId} not found.`);
    }

    const rows: TaxStatementRow[] = [];
    for await (const batch of this.iterateInvestmentBatches(investorId, year, {
      scope,
    })) {
      for (const inv of batch) {
        rows.push(this.mapToTaxStatementRow(inv));
      }
    }

    const sum = (pick: (r: TaxStatementRow) => number) =>
      rows.reduce((acc, r) => acc + pick(r), 0);

    if (scope) {
      await recordReportQueryTelemetry(
        {
          reportType: 'tax_statement',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: rows.length,
          status: 'ok',
        },
        this.auditService,
      );
    }

    return {
      year,
      investorId,
      investorName:
        investor.companyDetails?.companyName?.trim() || investor.email,
      rows,
      totals: {
        tokenQuantity: sum((r) => r.tokenQuantity),
        investedUsd: sum((r) => r.investedUsd),
        returnedUsd: sum((r) => r.returnedUsd),
        feesUsd: sum((r) => r.feesUsd),
        incomeUsd: sum((r) => (r.category === 'income' ? r.netUsd : 0)),
        capitalLossUsd: sum((r) =>
          r.category === 'capital_loss' ? -r.netUsd : 0,
        ),
        netUsd: sum((r) => r.netUsd),
      },
      generatedAt: new Date().toISOString(),
      disclaimer: TAX_STATEMENT_DISCLAIMER,
    };
  }

  /** Render the statement as a PDF document using PDFKit. */
  renderStatementPdf(data: TaxStatementData): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const usd = (n: number) =>
        `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const left = doc.page.margins.left;
      const width =
        doc.page.width - doc.page.margins.left - doc.page.margins.right;

      doc
        .fontSize(20)
        .text('Agri-Fi Investment Tax Statement', { align: 'center' });
      doc.moveDown(0.3);
      doc.fontSize(12).text(`Tax year: ${data.year}`, { align: 'center' });
      doc.moveDown();

      doc.fontSize(10);
      doc.text(`Investor: ${data.investorName}`);
      doc.text(`Investor ID: ${data.investorId}`);
      doc.text(`Generated: ${data.generatedAt}`);
      doc.moveDown();

      const t = data.totals;
      doc.fontSize(12).text('Summary', { underline: true });
      doc.fontSize(10);
      doc.text(`Total invested: ${usd(t.investedUsd)}`);
      doc.text(`Total returned: ${usd(t.returnedUsd)}`);
      doc.text(`Fees paid: ${usd(t.feesUsd)}`);
      doc.text(`Token quantity: ${t.tokenQuantity}`);
      doc.moveDown(0.5);
      doc.text('Income / capital gains breakdown', { underline: true });
      doc.text(`Income (realised gain on deals): ${usd(t.incomeUsd)}`);
      doc.text(
        `Capital loss (principal not recovered): ${usd(t.capitalLossUsd)}`,
      );
      doc.text(`Net gain / (loss): ${usd(t.netUsd)}`);
      doc.moveDown();

      doc.fontSize(12).text('Investments', { underline: true });
      doc.moveDown(0.3);

      const cols = [
        { label: 'Date', w: 0.12 },
        { label: 'Deal ID', w: 0.26 },
        { label: 'Tokens', w: 0.1 },
        { label: 'Invested', w: 0.13 },
        { label: 'Returned', w: 0.13 },
        { label: 'Net', w: 0.13 },
        { label: 'Type', w: 0.13 },
      ];
      const drawRow = (cells: string[], bold = false) => {
        if (doc.y > doc.page.height - doc.page.margins.bottom - 20) {
          doc.addPage();
        }
        const y = doc.y;
        let x = left;
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
        cols.forEach((c, i) => {
          doc.text(cells[i], x, y, {
            width: c.w * width - 4,
            lineBreak: false,
          });
          x += c.w * width;
        });
        doc.y = y + 14;
        doc.x = left;
      };

      drawRow(
        cols.map((c) => c.label),
        true,
      );
      const typeLabel = {
        income: 'Income',
        capital_loss: 'Capital loss',
        capital_return: 'Capital return',
      } as const;
      for (const r of data.rows) {
        drawRow([
          r.date,
          r.dealId,
          String(r.tokenQuantity),
          usd(r.investedUsd),
          usd(r.returnedUsd),
          usd(r.netUsd),
          typeLabel[r.category],
        ]);
      }
      if (data.rows.length === 0) {
        doc
          .font('Helvetica')
          .fontSize(9)
          .text('No confirmed investments in this tax year.', left, doc.y);
      }

      doc.moveDown();
      doc
        .font('Helvetica-Oblique')
        .fontSize(8)
        .text(data.disclaimer, left, doc.y, { width });
      doc.end();
    });
  }

  /**
   * Generate the PDF inline for normal portfolios, or queue a background job
   * (PDF emailed as a download link) for large ones.
   */
  async requestStatement(
    investorId: string,
    year: number,
    scope?: ReportScope,
  ): Promise<TaxStatementResult> {
    const count = await this.confirmedInvestmentsQuery(
      investorId,
      year,
      scope,
    ).getCount();

    if (count > this.asyncThreshold) {
      const payload: TaxStatementJobPayload = { investorId, year };
      await this.queueService.emit(TAX_STATEMENT_GENERATE, payload);
      return { queued: true, year };
    }

    const data = await this.buildStatementData(investorId, year, scope);
    const pdf = await this.renderStatementPdf(data);
    return { queued: false, pdf, filename: `tax-statement-${year}.pdf` };
  }

  /**
   * Background path: generate the PDF, store it in S3 with explicit expiry
   * metadata and email a time-limited download link to the investor.
   */
  async generateAndEmailStatement(
    payload: TaxStatementJobPayload,
  ): Promise<{ key: string; url: string }> {
    const { investorId, year } = payload;
    const investor = await this.userRepo.findOne({ where: { id: investorId } });
    if (!investor) {
      throw new NotFoundException(`Investor ${investorId} not found.`);
    }
    const data = await this.buildStatementData(investorId, year);
    const pdf = await this.renderStatementPdf(data);

    const bucket = this.config.get<string>('AWS_S3_BUCKET', '');
    const key = `tax-statements/${investorId}/tax-statement-${year}.pdf`;
    const s3 = this.getS3();
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: pdf,
        ContentType: 'application/pdf',
        ServerSideEncryption: 'AES256',
        Expires: new Date(Date.now() + STATEMENT_LINK_TTL_SECONDS * 1000),
      }),
    );
    const url = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="tax-statement-${year}.pdf"`,
      }),
      { expiresIn: STATEMENT_LINK_TTL_SECONDS },
    );

    await this.notificationsService.sendEmail(
      investor.email,
      `Your ${year} Agri-Fi tax statement is ready`,
      `Your ${year} investment tax statement has been generated.\n\n` +
        `Download it here (link valid for 24 hours): ${url}\n`,
      `<p>Your ${year} investment tax statement has been generated.</p>` +
        `<p><a href="${url}">Download the PDF</a> (link valid for 24 hours).</p>`,
    );
    this.logger.log(`Tax statement ${year} emailed for investor ${investorId}`);
    return { key, url };
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  private resolveBatchSize(override?: number): number {
    const raw =
      override ??
      Number(
        this.config.get<number>('EXPORT_BATCH_SIZE', DEFAULT_EXPORT_BATCH_SIZE),
      );
    if (!Number.isFinite(raw) || raw < 1) {
      return DEFAULT_EXPORT_BATCH_SIZE;
    }
    return Math.min(Math.floor(raw), 1000);
  }

  private mapToTaxReportRow(inv: Investment): TaxReportRow {
    const extra = inv as unknown as Record<string, unknown>;
    const invested = parseFloat(String(inv.amountUsd ?? '0'));
    const returned = parseFloat(String(extra['returnAmountUsd'] ?? '0'));
    const fees = parseFloat(String(extra['feesUsd'] ?? '0'));
    const net = returned - invested - fees;
    return {
      dealName: inv.tradeDeal?.title ?? inv.tradeDealId,
      investedAmount: invested.toFixed(2),
      returnReceived: returned.toFixed(2),
      netGainLoss: net.toFixed(2),
      feesUsd: fees.toFixed(2),
      currency: 'USD',
      closedAt: inv.createdAt.toISOString().slice(0, 10),
    };
  }

  private mapToTaxStatementRow(inv: Investment): TaxStatementRow {
    const extra = inv as unknown as Record<string, unknown>;
    const invested = parseFloat(String(inv.amountUsd ?? '0'));
    const returned = parseFloat(String(extra['returnAmountUsd'] ?? '0'));
    const fees = parseFloat(String(extra['feesUsd'] ?? '0'));
    const net = returned - invested - fees;
    return {
      investmentId: inv.id,
      dealId: inv.tradeDealId,
      dealName: inv.tradeDeal?.title ?? inv.tradeDealId,
      date: inv.createdAt.toISOString().slice(0, 10),
      tokenQuantity: Number(inv.tokenAmount ?? 0),
      investedUsd: invested,
      returnedUsd: returned,
      feesUsd: fees,
      netUsd: net,
      category:
        net > 0 ? 'income' : net < 0 ? 'capital_loss' : 'capital_return',
    };
  }

  private formatCsvRow(row: TaxReportRow): string {
    return [
      `"${row.dealName.replace(/"/g, '""')}"`,
      row.investedAmount,
      row.returnReceived,
      row.netGainLoss,
      row.feesUsd,
      row.currency,
      row.closedAt,
    ].join(',');
  }

  private toPublicJobStatus(job: InternalExportJob): ExportJobStatus {
    return {
      exportId: job.exportId,
      investorId: job.investorId,
      year: job.year,
      format: job.format,
      status: job.status,
      rowsProcessed: job.rowsProcessed,
      totalRows: job.totalRows,
      batchesProcessed: job.batchesProcessed,
      progressPercent: job.progressPercent,
      bytesWritten: job.bytesWritten,
      createdAt: job.createdAt,
      expiresAt: job.expiresAt,
      completedAt: job.completedAt,
      error: job.error,
    };
  }

  private async expireExportJob(exportId: string): Promise<void> {
    const job = this.exportJobs.get(exportId);
    if (!job) return;
    if (job.expiryTimer) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
    }
    if (job.tempFilePath) {
      await this.safeUnlink(job.tempFilePath);
      job.tempFilePath = null;
    }
    if (job.status === 'completed') {
      job.status = 'expired';
    }
  }

  private async safeUnlink(filePath: string): Promise<void> {
    try {
      await fs.unlink(filePath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        this.logger.warn(
          `Failed to clean up temp export file ${filePath}: ${err?.message}`,
        );
      }
    }
  }

  private getS3(): S3Client {
    this.s3 ??= new S3Client({
      region: this.config.get<string>('AWS_REGION', 'us-east-1'),
      credentials: {
        accessKeyId: this.config.get<string>('AWS_ACCESS_KEY_ID', ''),
        secretAccessKey: this.config.get<string>('AWS_SECRET_ACCESS_KEY', ''),
      },
    });
    return this.s3;
  }
}
