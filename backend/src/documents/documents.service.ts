import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { LazyModuleLoader } from '@nestjs/core';
import { AuditService } from '../audit/audit.service';
import { ClamScanService } from './clam-scan.service';
import { StorageService } from '../storage/storage.service';
import { StorageModule } from '../storage/storage.module';
import { StellarService } from '../stellar/stellar.service';
import { TradeDealsService } from '../trade-deals/trade-deals.service';
import { SettlementService } from '../settlement/settlement.service';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { buildDocumentMemo } from '../stellar/anchor-memo';
import { isValidIpfsCid } from './ipfs-cid';
import { extname } from 'path';
// openpgp@4 is CommonJS-compatible; openpgp@5+ is ESM-only and would break here.
import * as openpgp from 'openpgp';
// file-type@17+ is ESM-only and would break here; v16 is the last CJS release.
import { fromBuffer as fileTypeFromBuffer } from 'file-type';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import {
  WatermarkService,
  WatermarkOptions,
} from './watermark.service';
import { DocumentClassificationService } from './document-classification.service';
import { DealSummaryService } from '../ai/deal-summary.service';

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
]);
const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.sh', '.ps1', '.psm1', '.vbs', '.vbe',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.php', '.asp',
  '.aspx', '.jsp', '.py', '.rb', '.pl', '.lua', '.dll', '.so',
  '.dylib', '.elf', '.svg', '.xml', '.html', '.htm', '.xhtml',
  '.zip', '.tar', '.gz', '.7z', '.rar',
]);
const MAX_FILENAME_LENGTH = 255;

function sanitizeFilename(raw: string): string {
  return raw
    .replace(/\.\.[/\\]/g, '')
    .replace(/\0/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);
}

interface UploadChunkSession {
  fileId: string;
  totalChunks: number;
  nextChunkIndex: number;
  receivedChunks: Map<number, Buffer>;
  expiresAt: number;
}

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);
  private storageServicePromise: Promise<StorageService> | null = null;
  private readonly scannedFiles = new WeakSet<object>();
  private readonly validatedFiles = new WeakSet<object>();
  private readonly uploadChunkSessions = new Map<string, UploadChunkSession>();
  private readonly uploadChunkSessionTtlMs = 60 * 60 * 1000;

  constructor(
    private readonly lazyModuleLoader: LazyModuleLoader,
    private readonly stellarService: StellarService,
    private readonly tradeDealsService: TradeDealsService,
    private readonly settlementService: SettlementService,
    private readonly config: ConfigService,
    private readonly clamScanService: ClamScanService,
    private readonly auditService: AuditService,
    private readonly classificationService: DocumentClassificationService,
    @Optional() private readonly watermarkService?: WatermarkService,
    @Optional() private readonly dealSummaryService?: DealSummaryService,
  ) {}

  /**
   * Fire-and-forget AI summary regeneration after a deal's documents change.
   * Failures are swallowed so they never block the upload request.
   */
  private triggerDealSummaryRegeneration(tradeDealId: string): void {
    if (!this.dealSummaryService) return;
    this.dealSummaryService
      .generateForDeal(tradeDealId)
      .catch(() => undefined);
  }

  /**
   * Whether malware scanning is required for uploads. Defaults to enabled;
   * production env validation force-enables it, so disabling is only
   * possible outside production (e.g. local development).
   */
  isScanningEnabled(): boolean {
    const raw = this.config?.get?.<string | boolean>('CLAM_SCAN_ENABLED');
    if (raw === undefined || raw === null || raw === '') return true;
    return raw === true || String(raw).toLowerCase() === 'true';
  }

  /**
   * Scan a document before it is persisted.
   *
   * Fails closed: if scanning is enabled and ClamAV is unreachable, times out,
   * or returns an unexpected response, the upload is rejected with
   * `503 SCAN_UNAVAILABLE` and nothing is stored (#967).
   */
  async scanBeforeUpload(
    file: Express.Multer.File,
    userId: string,
  ): Promise<void> {
    if (this.scannedFiles.has(file)) return;

    if (!this.isScanningEnabled()) {
      return;
    }

    try {
      const result = await this.clamScanService.scan(file.buffer);
      if (!result.isClean) {
        await this.auditService
          .logEvent({
            actorId: userId,
            actorRole: 'user',
            route: 'POST /api/v1/documents',
            statusCode: 422,
            requestDetails: { reason: 'malware_detected' },
          })
          .catch(() => null);
        throw new UnprocessableEntityException(
          `File rejected: virus detected (${result.virusName ?? 'Unknown'})`,
        );
      }
      this.scannedFiles.add(file);
    } catch (error) {
      if (error instanceof UnprocessableEntityException) throw error;

      this.logger.error(
        `ClamAV scan unavailable; rejecting upload (fail-closed): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'SCAN_UNAVAILABLE',
        message:
          'Document security scanning is unavailable; upload rejected. ' +
          'This service fails closed rather than accepting unscanned files.',
      });
    }
  }

  async validateUploadedFile(
    file: Express.Multer.File,
    userId: string,
  ): Promise<void> {
    if (this.validatedFiles.has(file)) return;

    file.originalname = sanitizeFilename(file.originalname ?? '');
    const extension = extname(file.originalname).toLowerCase();
    const segments = file.originalname.split('.');
    const embeddedExtension =
      segments.length >= 3
        ? `.${segments[segments.length - 2].toLowerCase()}`
        : '';
    const dangerousExtension =
      BLOCKED_EXTENSIONS.has(extension) ||
      BLOCKED_EXTENSIONS.has(embeddedExtension);
    const detected = file.buffer
      ? await fileTypeFromBuffer(file.buffer)
      : undefined;
    const valid =
      !dangerousExtension &&
      ALLOWED_MIME_TYPES.has(file.mimetype) &&
      detected !== undefined &&
      detected.mime === file.mimetype;
    const statusCode = valid ? 200 : 400;

    await this.auditService.logEvent({
      actorId: userId,
      actorRole: 'user',
      action: 'documents.upload.content_validation',
      route: 'POST /api/v1/documents',
      statusCode,
      requestDetails: {
        declaredMimeType: file.mimetype,
        detectedMimeType: detected?.mime ?? null,
        extension: extension || null,
        sizeBytes: file.size ?? file.buffer?.length ?? 0,
        accepted: valid,
      },
    });

    if (!valid) {
      throw new BadRequestException(
        'File content does not match a supported document type (PDF, PNG, JPEG).',
      );
    }

    this.validatedFiles.add(file);
  }

  /**
   * StorageModule constructs an S3Client on init, so it's excluded from
   * DocumentsModule's static imports and loaded on first use instead —
   * document upload is the only feature that needs it.
   */
  private async getStorageService(): Promise<StorageService> {
    return this.getStorageServicePublic();
  }

  /**
   * Public accessor for the lazily-loaded StorageService, so other services
   * within the documents module (e.g. SignatureRequestService) can reuse the
   * same singleton without re-triggering the LazyModuleLoader.
   */
  async getStorageServicePublic(): Promise<StorageService> {
    if (!this.storageServicePromise) {
      this.storageServicePromise = this.lazyModuleLoader
        .load(() => StorageModule)
        .then((moduleRef) => moduleRef.get(StorageService));
    }
    return this.storageServicePromise;
  }

  private pruneExpiredUploadSessions(): void {
    const now = Date.now();
    for (const [fileId, session] of this.uploadChunkSessions.entries()) {
      if (session.expiresAt <= now) {
        this.uploadChunkSessions.delete(fileId);
      }
    }
  }

  private getOrCreateUploadSession(fileId: string, totalChunks: number) {
    this.pruneExpiredUploadSessions();

    const existing = this.uploadChunkSessions.get(fileId);
    if (existing) {
      if (existing.totalChunks !== totalChunks) {
        throw new BadRequestException({
          code: 'UPLOAD_SESSION_MISMATCH',
          message:
            'Upload session already exists with different totalChunks. Resume or restart the upload.',
          fileId,
          expectedTotalChunks: existing.totalChunks,
          receivedTotalChunks: totalChunks,
        });
      }
      existing.expiresAt = Date.now() + this.uploadChunkSessionTtlMs;
      return existing;
    }

    const session: UploadChunkSession = {
      fileId,
      totalChunks,
      nextChunkIndex: 0,
      receivedChunks: new Map(),
      expiresAt: Date.now() + this.uploadChunkSessionTtlMs,
    };

    this.uploadChunkSessions.set(fileId, session);
    return session;
  }

  recordChunk(
    fileId: string,
    chunkIndex: number,
    totalChunks: number,
    chunk: Buffer,
  ): {
    fileId: string;
    chunkIndex: number;
    receivedCount: number;
    totalChunks: number;
    complete: boolean;
    nextChunkIndex: number;
    cursor: { fileId: string; nextChunkIndex: number; totalChunks: number };
    duplicate: boolean;
  } {
    const session = this.getOrCreateUploadSession(fileId, totalChunks);

    if (chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new BadRequestException({
        code: 'INVALID_CHUNK_INDEX',
        message: 'Chunk index is outside the valid range.',
        fileId,
        chunkIndex,
        totalChunks,
      });
    }

    if (session.receivedChunks.has(chunkIndex)) {
      return {
        fileId,
        chunkIndex,
        receivedCount: session.receivedChunks.size,
        totalChunks,
        complete: session.receivedChunks.size === totalChunks,
        nextChunkIndex: session.nextChunkIndex,
        cursor: {
          fileId,
          nextChunkIndex: session.nextChunkIndex,
          totalChunks,
        },
        duplicate: true,
      };
    }

    if (chunkIndex !== session.nextChunkIndex) {
      throw new BadRequestException({
        code: 'CHUNK_OUT_OF_ORDER',
        message: 'Chunk ordering is invalid or a chunk gap exists.',
        fileId,
        chunkIndex,
        expectedNextChunkIndex: session.nextChunkIndex,
        totalChunks,
      });
    }

    session.receivedChunks.set(chunkIndex, chunk);
    session.expiresAt = Date.now() + this.uploadChunkSessionTtlMs;
    while (session.receivedChunks.has(session.nextChunkIndex)) {
      session.nextChunkIndex += 1;
    }

    const complete = session.receivedChunks.size === totalChunks;

    return {
      fileId,
      chunkIndex,
      receivedCount: session.receivedChunks.size,
      totalChunks,
      complete,
      nextChunkIndex: session.nextChunkIndex,
      cursor: {
        fileId,
        nextChunkIndex: session.nextChunkIndex,
        totalChunks,
      },
      duplicate: false,
    };
  }

  getUploadCursor(fileId: string): {
    fileId: string;
    totalChunks: number;
    nextChunkIndex: number;
    receivedCount: number;
    complete: boolean;
    expiresAt: number;
  } {
    this.pruneExpiredUploadSessions();

    const session = this.uploadChunkSessions.get(fileId);
    if (!session) {
      throw new BadRequestException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'No upload session found for this fileId.',
        fileId,
      });
    }

    const complete = session.receivedChunks.size === session.totalChunks;

    return {
      fileId,
      totalChunks: session.totalChunks,
      nextChunkIndex: session.nextChunkIndex,
      receivedCount: session.receivedChunks.size,
      complete,
      expiresAt: session.expiresAt,
    };
  }

  assembleUploadedChunks(fileId: string): Buffer {
    this.pruneExpiredUploadSessions();

    const session = this.uploadChunkSessions.get(fileId);
    if (!session) {
      throw new BadRequestException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'No upload session found for this fileId.',
        fileId,
      });
    }

    if (session.receivedChunks.size < session.totalChunks) {
      throw new BadRequestException({
        code: 'MISSING_CHUNKS',
        message: 'The upload is incomplete and cannot be assembled yet.',
        fileId,
        receivedCount: session.receivedChunks.size,
        totalChunks: session.totalChunks,
        nextChunkIndex: session.nextChunkIndex,
      });
    }

    const orderedChunks = Array.from({ length: session.totalChunks }, (_, index) => {
      const chunk = session.receivedChunks.get(index);
      if (!chunk) {
        throw new BadRequestException({
          code: 'MISSING_CHUNKS',
          message: 'A required chunk is missing from the upload session.',
          fileId,
          missingChunkIndex: index,
        });
      }
      return chunk;
    });

    this.uploadChunkSessions.delete(fileId);
    return Buffer.concat(orderedChunks);
  }

  async handleUpload({
    file,
    docType,
    tradeDealId,
    userId,
    signatureAsc,
    watermark,
  }: {
    file: Express.Multer.File;
    docType: string;
    tradeDealId: string;
    userId: string;
    signatureAsc?: string;
    watermark?: WatermarkOptions;
  }) {
    await this.validateUploadedFile(file, userId);
    await this.scanBeforeUpload(file, userId);

    // 0a. Apply optional PDF watermark overlay (deal id, date, requester).
    //     When watermarking is requested the watermarked buffer is used for
    //     storage and Stellar anchoring, so the stored document carries the
    //     compliance overlay (issue #1005).
    let uploadBuffer = file.buffer;
    let uploadMimeType = file.mimetype;
    if (watermark && this.watermarkService) {
      const { buffer: watermarked, pageCount } =
        await this.watermarkService.applyWatermark(
          file.buffer,
          file.mimetype,
          watermark,
        );
      uploadBuffer = watermarked;
      uploadMimeType = file.mimetype;
      this.auditService
        .logEvent({
          actorId: userId,
          actorRole: 'user',
          route: 'POST /api/v1/documents',
          statusCode: 200,
          requestDetails: {
            documentType: docType,
            watermarkApplied: true,
            watermarkedPageCount: pageCount,
          },
        })
        .catch(() => null);
    }

    // 1. Compress file before upload to save storage space
    const { buffer: compressedBuffer, mimeType: compressedMimeType } =
      await this.compressFile(uploadBuffer, uploadMimeType);

    // 2. Upload (IPFS → S3 fallback handled internally)
    const storageService = await this.getStorageService();
    const { hash, url } = await storageService.upload(
      compressedBuffer,
      compressedMimeType,
    );

    if (!isValidIpfsCid(hash)) {
      throw new BadGatewayException(
        'Storage provider returned an invalid IPFS CID.',
      );
    }

    // 3. Anchor the IPFS CID on Stellar via Memo.hash(SHA-256(CID))
    const signerSecret = this.config.get<string>('STELLAR_PLATFORM_SECRET', '');
    const cidHash = createHash('sha256').update(hash).digest('hex');
    const memo = buildDocumentMemo(tradeDealId, cidHash);
    const { txId: stellarTxId } = await this.stellarService.anchorIpfsCid(
      hash,
      signerSecret,
    );

    // 4. Verify detached GnuPG signature if one was supplied (max 4 KB to
    //    prevent CPU exhaustion from oversized armored payloads).
    //    Verification uses the original (pre-compression) buffer since the
    //    signature was created against the source document.
    let signatureVerified = false;
    if (signatureAsc && signatureAsc.length <= 4096) {
      signatureVerified = await this.verifySignature(file.buffer, signatureAsc);
    }

    // 5. Persist using existing logic (VERY IMPORTANT)
    const doc = await this.tradeDealsService.addDocument({
      tradeDealId,
      uploaderId: userId,
      docType,
      ipfsHash: hash,
      storageUrl: url,
      stellarTxId,
      fileSizeBytes: compressedBuffer.length,
      memoText: memo,
      signatureVerified,
    });

    await this.classificationService.classify(doc, file.buffer, file.originalname);
    const classifiedDocument = await this.tradeDealsService.getDocument(doc.id);

    // 6. New documents may change the deal's plain-language summary (#1415).
    this.triggerDealSummaryRegeneration(tradeDealId);

    return {
      ...(classifiedDocument ?? doc),
      verificationUrl: this.stellarService.getVerificationUrl(stellarTxId),
    };
  }

  /**
   * Hook invoked when an admin approves a document (#899).
   * Triggers on-chain campaign settlement for verified harvest documents.
   */
  async onDocumentApproved(document: {
    id: string;
    tradeDealId: string;
    docType: string;
    signatureVerified: boolean;
    metadata?: Record<string, unknown>;
  }) {
    return this.settlementService.onDocumentApproved(document as any);
  }

  private async compressFile(
    buffer: Buffer,
    mimeType: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (mimeType.startsWith('image/')) {
      const image = sharp(buffer);
      const metadata = await image.metadata();
      if (
        (metadata.width && metadata.width > 2000) ||
        (metadata.height && metadata.height > 2000)
      ) {
        image.resize(2000, 2000, { fit: 'inside', withoutEnlargement: true });
      }
      const compressed = await image.webp().toBuffer();
      return { buffer: compressed, mimeType: 'image/webp' };
    }

    if (mimeType === 'application/pdf') {
      const pdfDoc = await PDFDocument.load(buffer);
      const compressed = await pdfDoc.save({ useObjectStreams: true });
      return { buffer: Buffer.from(compressed), mimeType };
    }

    return { buffer, mimeType };
  }

  private async verifySignature(
    fileBuffer: Buffer,
    armoredSig: string,
  ): Promise<boolean> {
    const trustedKeysRaw = this.config.get<string>(
      'TRUSTED_AUTHORITY_KEYS',
      '',
    );
    if (!trustedKeysRaw) return false;
    try {
      const publicKeys: openpgp.key.Key[] = [];
      for (const raw of trustedKeysRaw.split(',')) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const { keys, err } = await openpgp.key.readArmored(trimmed);
        if (err && err.length) continue;
        publicKeys.push(...keys);
      }
      if (!publicKeys.length) return false;

      const message = openpgp.message.fromBinary(new Uint8Array(fileBuffer));
      const signature = await openpgp.signature.readArmored(armoredSig);
      const result = await openpgp.verify({ message, signature, publicKeys });

      const validities = await Promise.all(
        result.signatures.map((s: any) => s.valid),
      );
      return validities.some((v: boolean | null) => v === true);
    } catch {
      return false;
    }
  }

  /**
   * Public wrapper around the private verifySignature so that
   * SignatureRequestService can reuse the same trusted-authority logic.
   */
  async verifyOpenPgpSignature(
    fileBuffer: Buffer,
    armoredSig: string,
  ): Promise<boolean> {
    return this.verifySignature(fileBuffer, armoredSig);
  }

  /**
   * Regenerate an existing document with a watermark applied, then re-upload.
   * Used when an earlier upload skipped the watermark option.
   *
   * Returns the updated document reference.
   */
  async regenerateWithWatermark(
    documentId: string,
    watermark: WatermarkOptions,
  ): Promise<{ ipfsHash: string; storageUrl: string }> {
    if (!this.watermarkService) {
      throw new BadRequestException(
        'WatermarkService is not available; cannot apply watermark.',
      );
    }

    const doc = await this.tradeDealsService.getDocument(documentId);
    if (!doc) {
      throw new NotFoundException('Document not found.');
    }

    const storageService = await this.getStorageService();
    const originalBuffer =
      await storageService.fetchAndVerifyIpfsDocument(doc.ipfsHash);

    const { buffer: watermarked } = await this.watermarkService
      .applyWatermark(originalBuffer, 'application/pdf', watermark);

    const { buffer: compressedBuffer, mimeType } = await this.compressFile(
      watermarked,
      'application/pdf',
    );

    const { hash, url } = await storageService.upload(
      compressedBuffer,
      mimeType,
    );

    if (!isValidIpfsCid(hash)) {
      throw new BadGatewayException(
        'Storage provider returned an invalid IPFS CID.',
      );
    }

    await this.tradeDealsService.updateDocumentStorage(documentId, hash, url);

    // Re-uploaded document content may change the deal summary (#1415).
    this.triggerDealSummaryRegeneration(doc.tradeDealId);

    return { ipfsHash: hash, storageUrl: url };
  }
}
