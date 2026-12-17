import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, LessThan, Not, IsNull, In } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Investment } from '../investments/entities/investment.entity';
import { DataRetentionLog } from './entities/data-retention-log.entity';
import { MailService } from '../mail/mail.service';

export const RETENTION_YEARS = 7;
export const NOTIFICATION_DAYS_BEFORE = 90;
export const ANONYMISED_NAME = 'Anonymised User';
export const ANONYMISED_EMAIL_DOMAIN = 'deleted.agri-fi';

/**
 * Configurable retention classes. Each class defines how long records of a
 * given document/user type must be kept before they become eligible for
 * deletion/anonymisation, and how far in advance administrative review
 * warnings should be raised.
 *
 * See docs/compliance/data-retention.md for the full policy matrix.
 */
export interface RetentionClassConfig {
  /** Stable identifier persisted on records and audit entries. */
  name: string;
  /** Human readable description of the policy. */
  description: string;
  /** Number of years a record must be retained. */
  retentionYears: number;
  /** Days before expiry at which an administrative review warning is raised. */
  reviewWarningDaysBefore: number;
  /** Document/user types governed by this class. */
  appliesTo: string[];
}

export const DEFAULT_RETENTION_CLASSES: RetentionClassConfig[] = [
  {
    name: 'user_account',
    description: 'Inactive user accounts and their profile PII.',
    retentionYears: RETENTION_YEARS,
    reviewWarningDaysBefore: NOTIFICATION_DAYS_BEFORE,
    appliesTo: ['user'],
  },
  {
    name: 'financial_records',
    description: 'Investment and transaction records retained for tax/audit purposes.',
    retentionYears: 10,
    reviewWarningDaysBefore: NOTIFICATION_DAYS_BEFORE,
    appliesTo: ['investment', 'transaction'],
  },
  {
    name: 'kyc_documents',
    description: 'Know-your-customer identity documents.',
    retentionYears: 5,
    reviewWarningDaysBefore: 60,
    appliesTo: ['kyc_document', 'identity_document'],
  },
  {
    name: 'support_correspondence',
    description: 'Support tickets and correspondence.',
    retentionYears: 3,
    reviewWarningDaysBefore: 30,
    appliesTo: ['support_ticket', 'message'],
  },
];

export type LegalHoldAction = 'hold' | 'release';

export interface LegalHoldAuditRecord {
  id: string;
  entityType: string;
  entityId: string;
  action: LegalHoldAction;
  reason: string;
  performedBy: string;
  performedAt: Date;
  retentionClass: string;
}

export interface NearExpiryWarning {
  entityType: string;
  entityId: string;
  retentionClass: string;
  expiresAt: Date;
  daysUntilExpiry: number;
  held: boolean;
}

export interface RetentionEvaluation {
  entityType: string;
  entityId: string;
  retentionClass: string;
  expiresAt: Date;
  eligibleForDeletion: boolean;
  blockedByLegalHold: boolean;
}

export interface RetentionCandidate {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  lastLoginAt: Date | null;
}

export interface AnonymisationResult {
  userId: string;
  previousEmail: string;
  anonymisedEmail: string;
  anonymisedAt: Date;
}

@Injectable()
export class DataRetentionService {
  private readonly logger = new Logger(DataRetentionService.name);

  /** Configurable retention classes keyed by class name. */
  private readonly retentionClasses = new Map<string, RetentionClassConfig>(
    DEFAULT_RETENTION_CLASSES.map((c) => [c.name, c]),
  );

  /** In-memory legal hold registry keyed by `${entityType}:${entityId}`. */
  private readonly legalHolds = new Map<string, { reason: string; heldAt: Date; heldBy: string }>();

  /** Append-only audit trail of legal hold / release actions. */
  private readonly legalHoldAudit: LegalHoldAuditRecord[] = [];

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Investment)
    private readonly investmentRepository: Repository<Investment>,
    @InjectRepository(DataRetentionLog)
    private readonly retentionLogRepository: Repository<DataRetentionLog>,
    private readonly dataSource: DataSource,
    private readonly mailService: MailService,
  ) {}

  /**
   * Register or override a retention class at runtime.
   */
  configureRetentionClass(config: RetentionClassConfig): void {
    this.retentionClasses.set(config.name, config);
  }

  /**
   * List all configured retention classes.
   */
  getRetentionClasses(): RetentionClassConfig[] {
    return Array.from(this.retentionClasses.values());
  }

  /**
   * Resolve the retention class governing a given document/user type.
   * Falls back to the user_account class when no explicit mapping exists.
   */
  resolveRetentionClass(entityType: string): RetentionClassConfig {
    for (const config of this.retentionClasses.values()) {
      if (config.appliesTo.includes(entityType)) {
        return config;
      }
    }
    return this.retentionClasses.get('user_account') ?? DEFAULT_RETENTION_CLASSES[0];
  }

  private holdKey(entityType: string, entityId: string): string {
    return `${entityType}:${entityId}`;
  }

  /**
   * Place a legal hold on an entity. Held records are never anonymised or
   * deleted, regardless of their retention schedule.
   */
  async placeLegalHold(
    entityType: string,
    entityId: string,
    reason: string,
    performedBy: string,
    now: Date = new Date(),
  ): Promise<LegalHoldAuditRecord> {
    const key = this.holdKey(entityType, entityId);
    this.legalHolds.set(key, { reason, heldAt: now, heldBy: performedBy });

    const retentionClass = this.resolveRetentionClass(entityType).name;
    const record: LegalHoldAuditRecord = {
      id: `${key}:hold:${now.getTime()}`,
      entityType,
      entityId,
      action: 'hold',
      reason,
      performedBy,
      performedAt: now,
      retentionClass,
    };
    this.legalHoldAudit.push(Object.freeze(record));

    await this.retentionLogRepository.save(
      this.retentionLogRepository.create({
        userId: entityType === 'user' ? entityId : undefined,
        action: 'legal_hold',
        performedAt: now,
        reason: `Legal hold placed (${retentionClass}): ${reason}`,
      }),
    );

    this.logger.log(`Legal hold placed on ${key} by ${performedBy}`);
    return record;
  }

  /**
   * Release a legal hold. The release itself is also recorded immutably.
   */
  async releaseLegalHold(
    entityType: string,
    entityId: string,
    reason: string,
    performedBy: string,
    now: Date = new Date(),
  ): Promise<LegalHoldAuditRecord> {
    const key = this.holdKey(entityType, entityId);
    this.legalHolds.delete(key);

    const retentionClass = this.resolveRetentionClass(entityType).name;
    const record: LegalHoldAuditRecord = {
      id: `${key}:release:${now.getTime()}`,
      entityType,
      entityId,
      action: 'release',
      reason,
      performedBy,
      performedAt: now,
      retentionClass,
    };
    this.legalHoldAudit.push(Object.freeze(record));

    await this.retentionLogRepository.save(
      this.retentionLogRepository.create({
        userId: entityType === 'user' ? entityId : undefined,
        action: 'legal_hold_released',
        performedAt: now,
        reason: `Legal hold released (${retentionClass}): ${reason}`,
      }),
    );

    this.logger.log(`Legal hold released on ${key} by ${performedBy}`);
    return record;
  }

  /**
   * Whether an entity is currently under legal hold.
   */
  isUnderLegalHold(entityType: string, entityId: string): boolean {
    return this.legalHolds.has(this.holdKey(entityType, entityId));
  }

  /**
   * Return the immutable audit trail of legal hold and release actions.
   */
  getLegalHoldAuditTrail(): LegalHoldAuditRecord[] {
    return [...this.legalHoldAudit];
  }

  /**
   * Evaluate whether an entity may be deleted/anonymised given its retention
   * class and legal hold state.
   */
  evaluateRetention(
    entityType: string,
    entityId: string,
    referenceDate: Date,
    now: Date = new Date(),
  ): RetentionEvaluation {
    const config = this.resolveRetentionClass(entityType);
    const expiresAt = new Date(referenceDate);
    expiresAt.setFullYear(expiresAt.getFullYear() + config.retentionYears);

    const held = this.isUnderLegalHold(entityType, entityId);
    const pastExpiry = expiresAt.getTime() <= now.getTime();

    return {
      entityType,
      entityId,
      retentionClass: config.name,
      expiresAt,
      eligibleForDeletion: pastExpiry && !held,
      blockedByLegalHold: held,
    };
  }

  /**
   * Generate administrative review warnings for records approaching expiry.
   * Held records are still reported but flagged as held.
   */
  findNearExpiryRecords(
    records: Array<{ entityType: string; entityId: string; referenceDate: Date }>,
    now: Date = new Date(),
  ): NearExpiryWarning[] {
    const warnings: NearExpiryWarning[] = [];

    for (const record of records) {
      const config = this.resolveRetentionClass(record.entityType);
      const expiresAt = new Date(record.referenceDate);
      expiresAt.setFullYear(expiresAt.getFullYear() + config.retentionYears);

      const msUntilExpiry = expiresAt.getTime() - now.getTime();
      const daysUntilExpiry = Math.ceil(msUntilExpiry / (1000 * 60 * 60 * 24));

      if (daysUntilExpiry <= config.reviewWarningDaysBefore && daysUntilExpiry >= 0) {
        warnings.push({
          entityType: record.entityType,
          entityId: record.entityId,
          retentionClass: config.name,
          expiresAt,
          daysUntilExpiry,
          held: this.isUnderLegalHold(record.entityType, record.entityId),
        });
      }
    }

    return warnings;
  }

  /**
   * Compute the cutoff date for inactivity: NOW() - INTERVAL '7 years'.
   */
  getInactivityCutoff(now: Date = new Date()): Date {
    const cutoff = new Date(now);
    cutoff.setFullYear(cutoff.getFullYear() - RETENTION_YEARS);
    return cutoff;
  }

  /**
   * Compute the notification cutoff: users whose last_login_at is older than
   * (7 years - 90 days) but not yet past the full 7-year cutoff should be notified.
   */
  getNotificationCutoff(now: Date = new Date()): Date {
    const cutoff = this.getInactivityCutoff(now);
    cutoff.setDate(cutoff.getDate() + NOTIFICATION_DAYS_BEFORE);
    return cutoff;
  }

  /**
   * Build the query identifying users eligible for anonymisation:
   * - last_login_at < NOW() - INTERVAL '7 years'
   * - no active investments
   * - retention_exempt = false
   */
  async findEligibleUsers(now: Date = new Date()): Promise<RetentionCandidate[]> {
    const cutoff = this.getInactivityCutoff(now);

    const qb = this.userRepository
      .createQueryBuilder('user')
      .where('user.last_login_at < :cutoff', { cutoff })
      .andWhere('(user.retention_exempt = false OR user.retention_exempt IS NULL)')
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM investments inv
          WHERE inv.user_id = user.id
            AND inv.status = :activeStatus
        )`,
        { activeStatus: 'active' },
      );

    const users = await qb.getMany();

    return users.map((u) => ({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      lastLoginAt: u.lastLoginAt,
    }));
  }

  /**
   * Build the query identifying users who should receive the 90-day advance
   * notification: last_login_at is older than (7 years - 90 days) but not yet
   * past the full 7-year cutoff, no active investments, not exempt, and not
   * already notified.
   */
  async findUsersToNotify(now: Date = new Date()): Promise<RetentionCandidate[]> {
    const fullCutoff = this.getInactivityCutoff(now);
    const notifyCutoff = this.getNotificationCutoff(now);

    const qb = this.userRepository
      .createQueryBuilder('user')
      .where('user.last_login_at < :notifyCutoff', { notifyCutoff })
      .andWhere('user.last_login_at >= :fullCutoff', { fullCutoff })
      .andWhere('(user.retention_exempt = false OR user.retention_exempt IS NULL)')
      .andWhere('(user.retention_notified_at IS NULL)')
      .andWhere(
        `NOT EXISTS (
          SELECT 1 FROM investments inv
          WHERE inv.user_id = user.id
            AND inv.status = :activeStatus
        )`,
        { activeStatus: 'active' },
      );

    const users = await qb.getMany();

    return users.map((u) => ({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      lastLoginAt: u.lastLoginAt,
    }));
  }

  /**
   * Anonymise a single user's PII and record the action in data_retention_log.
   */
  async anonymiseUser(user: RetentionCandidate, now: Date = new Date()): Promise<AnonymisationResult> {
    if (this.isUnderLegalHold('user', user.id)) {
      this.logger.warn(`Skipping anonymisation for user ${user.id}: under legal hold`);
      throw new Error(`User ${user.id} is under legal hold and cannot be anonymised`);
    }

    const anonymisedEmail = `anon_${user.id}@${ANONYMISED_EMAIL_DOMAIN}`;

    await this.dataSource.transaction(async (manager) => {
      await manager.update(User, user.id, {
        firstName: ANONYMISED_NAME,
        lastName: '',
        email: anonymisedEmail,
        phone: null,
        address: null,
        dateOfBirth: null,
        anonymisedAt: now,
      });

      const log = manager.create(DataRetentionLog, {
        userId: user.id,
        action: 'anonymised',
        previousEmail: user.email,
        anonymisedEmail,
        performedAt: now,
        reason: `Inactive for more than ${RETENTION_YEARS} years with no active investments`,
      });
      await manager.save(DataRetentionLog, log);
    });

    this.logger.log(`Anonymised user ${user.id} (${user.email} -> ${anonymisedEmail})`);

    return {
      userId: user.id,
      previousEmail: user.email,
      anonymisedEmail,
      anonymisedAt: now,
    };
  }

  /**
   * Send the 90-day advance notification email to a user.
   */
  async notifyUser(user: RetentionCandidate, now: Date = new Date()): Promise<void> {
    const scheduledDate = new Date(now);
    scheduledDate.setFullYear(scheduledDate.getFullYear() + RETENTION_YEARS);
    // The scheduled anonymisation is 90 days from now (since they're already past
    // the notify cutoff). Compute the actual date based on last login.
    const lastLogin = user.lastLoginAt ?? now;
    const anonymisationDate = new Date(lastLogin);
    anonymisationDate.setFullYear(anonymisationDate.getFullYear() + RETENTION_YEARS);

    await this.mailService.sendRetentionNotificationEmail({
      to: user.email,
      firstName: user.firstName ?? 'there',
      anonymisationDate,
    });

    await this.userRepository.update(user.id, {
      retentionNotifiedAt: now,
    });

    await this.retentionLogRepository.save(
      this.retentionLogRepository.create({
        userId: user.id,
        action: 'notified',
        previousEmail: user.email,
        performedAt: now,
        reason: `${NOTIFICATION_DAYS_BEFORE}-day advance notification sent`,
      }),
    );

    this.logger.log(`Sent retention notification to user ${user.id}`);
  }

  /**
   * Nightly cron: send advance notifications and anonymise eligible users.
   */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async runNightlyRetentionJob(): Promise<void> {
    const now = new Date();
    this.logger.log('Starting nightly data retention job');

    try {
      const toNotify = await this.findUsersToNotify(now);
      for (const user of toNotify) {
        try {
          await this.notifyUser(user, now);
        } catch (err) {
          this.logger.error(`Failed to notify user ${user.id}: ${(err as Error).message}`);
        }
      }

      const eligible = await this.findEligibleUsers(now);
      let anonymisedCount = 0;
      for (const user of eligible) {
        if (this.isUnderLegalHold('user', user.id)) {
          this.logger.log(`Skipping user ${user.id}: under legal hold`);
          continue;
        }
        try {
          await this.anonymiseUser(user, now);
          anonymisedCount += 1;
        } catch (err) {
          this.logger.error(`Failed to anonymise user ${user.id}: ${(err as Error).message}`);
        }
      }

      const nearExpiry = this.findNearExpiryRecords(
        eligible.map((u) => ({
          entityType: 'user',
          entityId: u.id,
          referenceDate: u.lastLoginAt ?? now,
        })),
        now,
      );
      for (const warning of nearExpiry) {
        this.logger.warn(
          `Administrative review required: ${warning.entityType} ${warning.entityId} ` +
            `(${warning.retentionClass}) expires in ${warning.daysUntilExpiry} days` +
            (warning.held ? ' [LEGAL HOLD]' : ''),
        );
      }

      this.logger.log(
        `Data retention job complete: notified=${toNotify.length}, anonymised=${anonymisedCount}, ` +
          `nearExpiryWarnings=${nearExpiry.length}`,
      );
    } catch (err) {
      this.logger.error(`Data retention job failed: ${(err as Error).message}`);
    }
  }
}