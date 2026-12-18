export type AuditLogType =
  | 'financial_transaction'
  | 'kyc_document'
  | 'operational'
  | 'debug';

export interface RetentionClassDefinition {
  /** Retention class identifier. */
  readonly type: AuditLogType;
  /** Human readable label used in admin UIs and audit reports. */
  readonly label: string;
  /** Documented retention period, expressed in years or days. */
  readonly retentionPeriod: string;
  /** Retention duration in days (approximate for multi-year classes). */
  readonly retentionDays: number;
  /** Number of days before expiry that an administrative review warning is raised. */
  readonly warningWindowDays: number;
  /** Whether legal holds may override the normal deletion schedule for this class. */
  readonly legalHoldApplies: boolean;
}

/**
 * Configurable document retention classes.
 *
 * | Class                   | Retention | Review warning | Legal hold |
 * | ----------------------- | --------- | -------------- | ---------- |
 * | financial_transaction   | 7 years   | 90 days        | yes        |
 * | kyc_document            | 5 years   | 60 days        | yes        |
 * | operational             | 1 year    | 30 days        | yes        |
 * | debug                   | 90 days   | 14 days        | no         |
 */
export const RETENTION_CLASSES: Readonly<
  Record<AuditLogType, RetentionClassDefinition>
> = Object.freeze({
  financial_transaction: Object.freeze({
    type: 'financial_transaction',
    label: 'Financial transaction records',
    retentionPeriod: '7 years',
    retentionDays: 7 * 365,
    warningWindowDays: 90,
    legalHoldApplies: true,
  }),
  kyc_document: Object.freeze({
    type: 'kyc_document',
    label: 'KYC documents',
    retentionPeriod: '5 years',
    retentionDays: 5 * 365,
    warningWindowDays: 60,
    legalHoldApplies: true,
  }),
  operational: Object.freeze({
    type: 'operational',
    label: 'Operational logs',
    retentionPeriod: '1 year',
    retentionDays: 365,
    warningWindowDays: 30,
    legalHoldApplies: true,
  }),
  debug: Object.freeze({
    type: 'debug',
    label: 'Debug logs',
    retentionPeriod: '90 days',
    retentionDays: 90,
    warningWindowDays: 14,
    legalHoldApplies: false,
  }),
});

export const RETENTION_CLASS_TYPES: readonly AuditLogType[] = Object.freeze([
  'financial_transaction',
  'kyc_document',
  'operational',
  'debug',
]);

export function isAuditLogType(value: string): value is AuditLogType {
  return (RETENTION_CLASS_TYPES as readonly string[]).includes(value);
}

export function getRetentionClass(
  logType: AuditLogType,
): RetentionClassDefinition {
  return RETENTION_CLASSES[logType];
}

export function listRetentionClasses(): RetentionClassDefinition[] {
  return RETENTION_CLASS_TYPES.map((type) => RETENTION_CLASSES[type]);
}

export function retentionWarningWindowDays(logType: AuditLogType): number {
  return RETENTION_CLASSES[logType].warningWindowDays;
}

/**
 * Returns the date at which an administrative review warning should be raised
 * for a document of the given class created at `createdAt`.
 */
export function retentionWarningAt(
  logType: AuditLogType,
  createdAt: Date = new Date(),
): Date {
  const warningAt = auditRetentionUntil(logType, createdAt);
  warningAt.setUTCDate(
    warningAt.getUTCDate() - RETENTION_CLASSES[logType].warningWindowDays,
  );
  return warningAt;
}

/**
 * True when the document is within its class warning window and not yet expired.
 */
export function isNearExpiry(
  logType: AuditLogType,
  createdAt: Date,
  now: Date = new Date(),
): boolean {
  const expiresAt = auditRetentionUntil(logType, createdAt);
  if (now >= expiresAt) {
    return false;
  }
  return now >= retentionWarningAt(logType, createdAt);
}

/**
 * True when the document has passed its retention period and may be deleted,
 * unless a legal hold is active.
 */
export function isEligibleForDeletion(
  logType: AuditLogType,
  createdAt: Date,
  now: Date = new Date(),
  legalHoldActive = false,
): boolean {
  if (legalHoldActive && RETENTION_CLASSES[logType].legalHoldApplies) {
    return false;
  }
  return now >= auditRetentionUntil(logType, createdAt);
}

export function classifyAuditLog(routeOrEntity: string): AuditLogType {
  const value = routeOrEntity.toLowerCase();
  if (/(^|[/_.-])(kyc|kycs|documents?)([/_.-]|$)/.test(value)) {
    return 'kyc_document';
  }
  if (
    /(investment|payout|payment|settlement|transaction|trade.?deal)/.test(value)
  ) {
    return 'financial_transaction';
  }
  return 'operational';
}

export function auditRetentionPeriod(logType: AuditLogType): string {
  return RETENTION_CLASSES[logType].retentionPeriod;
}

export function auditRetentionUntil(
  logType: AuditLogType,
  createdAt: Date = new Date(),
): Date {
  const retainedUntil = new Date(createdAt);
  if (logType === 'debug') {
    retainedUntil.setUTCDate(retainedUntil.getUTCDate() + 90);
  } else {
    const years =
      logType === 'financial_transaction'
        ? 7
        : logType === 'kyc_document'
          ? 5
          : 1;
    const targetYear = retainedUntil.getUTCFullYear() + years;
    const dayOfMonth = retainedUntil.getUTCDate();
    retainedUntil.setUTCDate(1);
    retainedUntil.setUTCFullYear(targetYear);
    const lastDayOfMonth = new Date(
      Date.UTC(targetYear, retainedUntil.getUTCMonth() + 1, 0),
    ).getUTCDate();
    retainedUntil.setUTCDate(Math.min(dayOfMonth, lastDayOfMonth));
  }
  return retainedUntil;
}
