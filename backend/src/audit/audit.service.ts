import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { Repository } from 'typeorm';
import { SystemAuditLog } from './entities/system-audit-log.entity';

export type FederatedLearningAuditEventType =
  | 'participant_onboarding'
  | 'round_completion'
  | 'contribution'
  | 'reward'
  | 'poisoning_rejection';

export interface FederatedLearningAuditEvent {
  eventType: FederatedLearningAuditEventType;
  participantId?: string;
  roundId?: string;
  details?: Record<string, any>;
  actorId?: string;
  ipAddress?: string;
}

export interface AuditQuery {
  actorId?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  startDate?: string;
  endDate?: string;
  page?: string;
  limit?: string;
}

export interface QuantumResistanceAuditResult {
  compliant: boolean;
  totalSensitiveRecords: number;
  nonCompliantRecordIds: string[];
  checkedAt: Date;
}

export const QUANTUM_RESISTANT_ALGORITHMS = [
  'ML-KEM-768+X25519',
  'ML-DSA-65',
] as const;

export interface AuditExportFilters {
  startDate?: string;
  endDate?: string;
  accountId?: string;
  action?: string;
  actorId?: string;
}

export interface RateLimitViolationEvent {
  userId?: string;
  endpoint: string;
  timestamp?: Date | string;
  role?: string;
  limit?: number;
  remaining?: number;
  resetAt?: Date | string;
  ipAddress?: string;
  method?: string;
  details?: Record<string, any>;
}

export interface AuditExportManifest {
  exportId: string;
  generatedAt: string;
  generatedBy: string;
  filters: AuditExportFilters;
  recordCount: number;
  sha256: string;
  algorithm: 'sha256';
  maskingApplied: boolean;
  encryptionApplied: boolean;
}

export interface AuditExportPackage {
  manifest: AuditExportManifest;
  records: Array<Record<string, any>>;
}

export interface AuthorizationDeniedEvent {
  actorId?: string;
  role?: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  reason?: string;
  accountId?: string;
  tenantId?: string;
  ipAddress?: string;
  details?: Record<string, any>;
}

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|ssn|social[_-]?security|credit[_-]?card|card[_-]?number|cvv|authorization|cookie|session)/i;

const MASK_VALUE = '[REDACTED]';

function maskSensitiveValues(value: any): any {
  if (Array.isArray(value)) return value.map((item) => maskSensitiveValues(item));
  if (value && typeof value === 'object') {
    const masked: Record<string, any> = {};
    for (const [key, nested] of Object.entries(value)) {
      masked[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? MASK_VALUE
        : maskSensitiveValues(nested);
    }
    return masked;
  }
  return value;
}

function canonicalJson(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function positiveInteger(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) {
    throw new BadRequestException(`Expected an integer from 1 to ${max}.`);
  }
  return Number(value);
}

function auditDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestException('Invalid audit date.');
  return date;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    @InjectRepository(SystemAuditLog)
    private readonly auditRepository: Repository<SystemAuditLog>,
  ) {}

  async logEvent(
    entry: Partial<SystemAuditLog>,
  ): Promise<SystemAuditLog | null> {
    try {
      const auditLog = this.auditRepository.create(entry);
      return await this.auditRepository.save(auditLog);
    } catch (err: any) {
      this.logger.error(
        `Failed to persist system audit log: ${err?.message || err}`,
        err?.stack,
      );
      return null;
    }
  }

  async findAll(
    query: AuditQuery = {},
    complianceDomain?: string,
  ): Promise<{ data: SystemAuditLog[]; total: number; page: number; limit: number }> {
    const page = positiveInteger(query.page, 1, 1_000_000);
    const limit = positiveInteger(query.limit, 100, 500);
    const start = auditDate(query.startDate);
    const end = auditDate(query.endDate);
    if (start && end && start > end) {
      throw new BadRequestException('startDate must be before endDate.');
    }
    const qb = this.auditRepository.createQueryBuilder('audit');
    if (query.actorId) qb.andWhere('audit.actorId = :actorId', { actorId: query.actorId });
    if (query.action) qb.andWhere('audit.action = :action', { action: query.action });
    if (query.resourceType) qb.andWhere('audit.resourceType = :resourceType', { resourceType: query.resourceType });
    if (query.resourceId) qb.andWhere('audit.resourceId = :resourceId', { resourceId: query.resourceId });
    if (start) qb.andWhere('audit.createdAt >= :start', { start });
    if (end) qb.andWhere('audit.createdAt <= :end', { end });
    if (complianceDomain) qb.andWhere('audit.complianceDomain = :complianceDomain', { complianceDomain });
    const [data, total] = await qb
      .orderBy('audit.createdAt', 'DESC')
      .addOrderBy('audit.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();
    return { data, total, page, limit };
  }

  /**
   * Log a federated learning participation event so network activity
   * (onboarding, round completion, contributions, rewards, poisoning
   * rejections) is traceable through the system audit log.
   */
  async logFederatedLearningEvent(
    event: FederatedLearningAuditEvent,
  ): Promise<SystemAuditLog | null> {
    const { eventType, participantId, roundId, details, actorId, ipAddress } =
      event;

    const entry: Partial<SystemAuditLog> = {
      action: `federated_learning.${eventType}`,
      actorId,
      ipAddress,
      metadata: {
        eventType,
        participantId,
        roundId,
        ...(details || {}),
      },
    } as Partial<SystemAuditLog>;

    return this.logEvent(entry);
  }

  async logParticipantOnboarding(
    participantId: string,
    details?: Record<string, any>,
  ): Promise<SystemAuditLog | null> {
    return this.logFederatedLearningEvent({
      eventType: 'participant_onboarding',
      participantId,
      details,
    });
  }

  async logRoundCompletion(
    roundId: string,
    details?: Record<string, any>,
  ): Promise<SystemAuditLog | null> {
    return this.logFederatedLearningEvent({
      eventType: 'round_completion',
      roundId,
      details,
    });
  }

  async logContribution(
    participantId: string,
    roundId: string,
    details?: Record<string, any>,
  ): Promise<SystemAuditLog | null> {
    return this.logFederatedLearningEvent({
      eventType: 'contribution',
      participantId,
      roundId,
      details,
    });
  }

  async logReward(
    participantId: string,
    details?: Record<string, any>,
  ): Promise<SystemAuditLog | null> {
    return this.logFederatedLearningEvent({
      eventType: 'reward',
      participantId,
      details,
    });
  }

  async logPoisoningRejection(
    participantId: string,
    roundId: string,
    details?: Record<string, any>,
  ): Promise<SystemAuditLog | null> {
    return this.logFederatedLearningEvent({
      eventType: 'poisoning_rejection',
      participantId,
      roundId,
      details,
    });
  }

  /**
   * Record a rate-limit violation in the audit trail, capturing the user,
   * endpoint and timestamp so abusive traffic can be investigated later.
   */
  async logRateLimitViolation(
    event: RateLimitViolationEvent,
  ): Promise<SystemAuditLog | null> {
    const timestamp =
      event.timestamp instanceof Date
        ? event.timestamp
        : event.timestamp
          ? new Date(event.timestamp)
          : new Date();
    const resetAt =
      event.resetAt instanceof Date
        ? event.resetAt
        : event.resetAt
          ? new Date(event.resetAt)
          : undefined;

    const entry: Partial<SystemAuditLog> = {
      action: 'rate_limit.violation',
      actorId: event.userId,
      resourceType: 'rate_limit',
      resourceId: event.endpoint,
      ipAddress: event.ipAddress,
      metadata: {
        userId: event.userId ?? null,
        endpoint: event.endpoint,
        timestamp: timestamp.toISOString(),
        role: event.role ?? null,
        limit: event.limit ?? null,
        remaining: event.remaining ?? null,
        resetAt: resetAt ? resetAt.toISOString() : null,
        method: event.method ?? null,
        ...(event.details || {}),
      },
    } as Partial<SystemAuditLog>;

    return this.logEvent(entry);
  }

  /**
   * Record the algorithm suite used to protect a sensitive resource so that
   * quantum-resistance coverage can be verified later.
   */
  /**
   * Record a denied authorization attempt so that least-privilege regressions
   * (missing roles, cross-account or cross-tenant access) remain traceable.
   */
  async logAuthorizationDenied(
    event: AuthorizationDeniedEvent,
  ): Promise<SystemAuditLog | null> {
    const {
      actorId,
      role,
      action,
      resourceType,
      resourceId,
      reason,
      accountId,
      tenantId,
      ipAddress,
      details,
    } = event;

    return this.logEvent({
      action: 'authorization.denied',
      actorId,
      ipAddress,
      resourceType,
      resourceId,
      metadata: {
        attemptedAction: action,
        role: role ?? null,
        reason: reason ?? 'forbidden',
        accountId: accountId ?? null,
        tenantId: tenantId ?? null,
        ...(details || {}),
      },
    } as Partial<SystemAuditLog>);
  }

  async logCryptoSuite(
    resourceType: string,
    resourceId: string,
    suite: string,
    actorId?: string,
  ): Promise<SystemAuditLog | null> {
    return this.logEvent({
      action: 'crypto.suite_applied',
      actorId,
      resourceType,
      resourceId,
      metadata: { suite, quantumResistant: this.isQuantumResistantSuite(suite) },
    } as Partial<SystemAuditLog>);
  }

  isQuantumResistantSuite(suite: string): boolean {
    return (QUANTUM_RESISTANT_ALGORITHMS as readonly string[]).some((alg) =>
      suite.includes(alg),
    );
  }

  /**
   * Verify that every sensitive audit record was protected with a
   * quantum-resistant suite. Records lacking a recorded suite are reported
   * as non-compliant.
   */
  async verifyQuantumResistance(
    resourceType?: string,
  ): Promise<QuantumResistanceAuditResult> {
    const qb = this.auditRepository
      .createQueryBuilder('audit')
      .where('audit.complianceDomain IS NOT NULL');
    if (resourceType) {
      qb.andWhere('audit.resourceType = :resourceType', { resourceType });
    }
    const records = await qb.getMany();
    const nonCompliantRecordIds = records
      .filter((r) => {
        const suite = (r.metadata as any)?.suite;
        return typeof suite !== 'string' || !this.isQuantumResistantSuite(suite);
      })
      .map((r) => String(r.id));
    return {
      compliant: nonCompliantRecordIds.length === 0,
      totalSensitiveRecords: records.length,
      nonCompliantRecordIds,
      checkedAt: new Date(),
    };
  }

  /**
   * Build a tamper-evident, accountable audit export for regulatory review.
   * Sensitive values are masked, a SHA-256 manifest hash is computed over the
   * canonical payload, and the export generation is written to the audit log.
   */
  async generateAccountableExport(
    filters: AuditExportFilters,
    requestedBy: string,
  ): Promise<AuditExportPackage> {
    if (!requestedBy) {
      throw new BadRequestException('An authorized requester is required.');
    }
    const start = auditDate(filters.startDate);
    const end = auditDate(filters.endDate);
    if (start && end && start > end) {
      throw new BadRequestException('startDate must be before endDate.');
    }

    const qb = this.auditRepository.createQueryBuilder('audit');
    if (filters.actorId) qb.andWhere('audit.actorId = :actorId', { actorId: filters.actorId });
    if (filters.action) qb.andWhere('audit.action = :action', { action: filters.action });
    if (filters.accountId) {
      qb.andWhere(
        '(audit.actorId = :accountId OR audit.resourceId = :accountId)',
        { accountId: filters.accountId },
      );
    }
    if (start) qb.andWhere('audit.createdAt >= :start', { start });
    if (end) qb.andWhere('audit.createdAt <= :end', { end });

    const rows = await qb
      .orderBy('audit.createdAt', 'ASC')
      .addOrderBy('audit.id', 'ASC')
      .getMany();

    const records = rows.map((row) => ({
      id: String(row.id),
      action: row.action,
      actorId: row.actorId ?? null,
      resourceType: row.resourceType ?? null,
      resourceId: row.resourceId ?? null,
      complianceDomain: row.complianceDomain ?? null,
      ipAddress: row.ipAddress ?? null,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
      metadata: maskSensitiveValues((row as any).metadata ?? null),
    }));

    const generatedAt = new Date().toISOString();
    const exportId = createHash('sha256')
      .update(`${requestedBy}:${generatedAt}:${records.length}`)
      .digest('hex')
      .slice(0, 32);

    const manifestBase = {
      exportId,
      generatedAt,
      generatedBy: requestedBy,
      filters: {
        startDate: filters.startDate,
        endDate: filters.endDate,
        accountId: filters.accountId,
        action: filters.action,
        actorId: filters.actorId,
      },
      recordCount: records.length,
      algorithm: 'sha256' as const,
      maskingApplied: true,
      encryptionApplied: false,
    };

    const sha256 = createHash('sha256')
      .update(canonicalJson({ manifest: manifestBase, records }))
      .digest('hex');

    const manifest: AuditExportManifest = { ...manifestBase, sha256 };

    await this.logEvent({
      action: 'audit.export.generated',
      actorId: requestedBy,
      resourceType: 'audit_export',
      resourceId: exportId,
      metadata: {
        exportId,
        recordCount: records.length,
        sha256,
        filters: manifest.filters,
      },
    } as Partial<SystemAuditLog>);

    return { manifest, records };
  }

  /**
   * Authorize and audit a download of a previously generated export package.
   * Verifies the manifest hash before returning the package.
   */
  async authorizeExportDownload(
    pkg: AuditExportPackage,
    requestedBy: string,
    allowed: boolean,
  ): Promise<AuditExportPackage> {
    if (!requestedBy) {
      throw new BadRequestException('An authorized requester is required.');
    }
    if (!allowed) {
      await this.logEvent({
        action: 'audit.export.download_denied',
        actorId: requestedBy,
        resourceType: 'audit_export',
        resourceId: pkg?.manifest?.exportId,
        metadata: { exportId: pkg?.manifest?.exportId },
      } as Partial<SystemAuditLog>);
      throw new BadRequestException('Export download is not authorized.');
    }

    const { sha256, ...manifestBase } = pkg.manifest;
    const expected = createHash('sha256')
      .update(canonicalJson({ manifest: manifestBase, records: pkg.records }))
      .digest('hex');
    if (expected !== sha256) {
      await this.logEvent({
        action: 'audit.export.download_tampered',
        actorId: requestedBy,
        resourceType: 'audit_export',
        resourceId: pkg.manifest.exportId,
        metadata: { exportId: pkg.manifest.exportId, expected, actual: sha256 },
      } as Partial<SystemAuditLog>);
      throw new BadRequestException('Export manifest hash verification failed.');
    }

    await this.logEvent({
      action: 'audit.export.downloaded',
      actorId: requestedBy,
      resourceType: 'audit_export',
      resourceId: pkg.manifest.exportId,
      metadata: {
        exportId: pkg.manifest.exportId,
        recordCount: pkg.records.length,
        sha256,
      },
    } as Partial<SystemAuditLog>);

    return pkg;
  }
}
