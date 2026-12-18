import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

export enum WithdrawalSettlementItemStatus {
  SETTLED = 'settled',
  PARTIALLY_SETTLED = 'partially_settled',
  PENDING_RETRY = 'pending_retry',
  FAILED = 'failed',
}

/**
 * Distinct per-chunk provider settlement result for a SEP-24 withdrawal (#1493).
 *
 * When a payment provider settles only part of a payout batch or splits a
 * withdrawal across multiple settlement responses, each provider result is
 * stored as a distinct row so:
 * - Partial settlements are represented separately from full settlements/failures
 * - Remaining unsettled units stay pending with an explicit retry deadline
 * - Exact BigNumber totals reconcile 1:1 with provider totals
 * - Admin views can inspect partial and failed items directly
 */
@Entity('withdrawal_settlement_items')
@Unique('uq_withdrawal_settlement_provider_id', ['providerSettlementId'])
@Index('idx_withdrawal_settlement_tx', ['transactionId', 'createdAt'])
@Index('idx_withdrawal_settlement_batch', ['batchId', 'status'])
@Index('idx_withdrawal_settlement_status_deadline', ['status', 'retryDeadline'])
export class WithdrawalSettlementItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'transaction_id', type: 'varchar', length: 128 })
  transactionId: string;

  @Column({ name: 'batch_id', type: 'varchar', length: 128, nullable: true })
  batchId: string | null;

  @Column({ name: 'provider_settlement_id', type: 'varchar', length: 255 })
  providerSettlementId: string;

  @Column({ type: 'varchar', length: 32 })
  status: WithdrawalSettlementItemStatus;

  @Column({
    name: 'requested_units',
    type: 'decimal',
    precision: 36,
    scale: 7,
  })
  requestedUnits: string;

  @Column({
    name: 'settled_units',
    type: 'decimal',
    precision: 36,
    scale: 7,
  })
  settledUnits: string;

  @Column({
    name: 'remaining_units',
    type: 'decimal',
    precision: 36,
    scale: 7,
  })
  remainingUnits: string;

  @Column({
    name: 'provider_fee_units',
    type: 'decimal',
    precision: 36,
    scale: 7,
    default: '0.0000000',
  })
  providerFeeUnits: string;

  @Column({ name: 'attempt_number', type: 'int', default: 1 })
  attemptNumber: number;

  @Column({ name: 'retry_deadline', type: 'timestamptz', nullable: true })
  retryDeadline: Date | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ name: 'provider_payload', type: 'jsonb', nullable: true })
  providerPayload: Record<string, unknown> | null;

  @Column({ name: 'settled_at', type: 'timestamptz', nullable: true })
  settledAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
