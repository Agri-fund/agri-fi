import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
  Unique,
} from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';

export enum InvestmentSnapshotEntryType {
  POSTING = 'posting',
  REVERSAL = 'reversal',
  SETTLEMENT = 'settlement',
  ADJUSTMENT = 'adjustment',
}

/**
 * Immutable append-only investment balance snapshot / ledger entry (#1492).
 *
 * Every posted financial transaction (confirmation, settlement, reversal/refund)
 * appends a new row linked to the prior snapshot via `sequenceNumber` and a
 * SHA-256 hash chain (`previousSnapshotHash` -> `snapshotHash`).
 *
 * Historical rows are never mutated — reversals append a compensating entry
 * referencing `reversalOfSnapshotId`. Database-level triggers also block
 * UPDATE and DELETE on this table.
 */
@Entity('investment_balance_snapshots')
@Unique('uq_inv_balance_snapshots_tx_ref', ['transactionRef'])
@Unique('uq_inv_balance_snapshots_inv_seq', ['investmentId', 'sequenceNumber'])
@Index('idx_inv_balance_snapshots_investor_created', [
  'investorId',
  'createdAt',
])
@Index('idx_inv_balance_snapshots_deal_created', ['tradeDealId', 'createdAt'])
@Index('idx_inv_balance_snapshots_reversal_of', ['reversalOfSnapshotId'])
export class InvestmentBalanceSnapshot {
  @PrimaryGeneratedColumn('uuid')
  @ApiProperty({ description: 'Unique snapshot UUID' })
  id: string;

  @Column({ name: 'investment_id', type: 'uuid' })
  @ApiProperty({ description: 'Linked investment UUID' })
  investmentId: string;

  @Column({ name: 'investor_id', type: 'uuid' })
  @ApiProperty({ description: 'Investor user UUID' })
  investorId: string;

  @Column({ name: 'trade_deal_id', type: 'uuid' })
  @ApiProperty({ description: 'Associated trade deal UUID' })
  tradeDealId: string;

  @Column({ name: 'sequence_number', type: 'int' })
  @ApiProperty({
    description: 'Strictly monotonic per-investment snapshot sequence number',
    example: 1,
  })
  sequenceNumber: number;

  @Column({
    name: 'entry_type',
    type: 'varchar',
    length: 32,
    default: InvestmentSnapshotEntryType.POSTING,
  })
  @ApiProperty({ enum: InvestmentSnapshotEntryType })
  entryType: InvestmentSnapshotEntryType;

  @Column({ name: 'transaction_ref', type: 'varchar', length: 255 })
  @ApiProperty({
    description:
      'Idempotency key linking this snapshot to its originating posted transaction',
  })
  transactionRef: string;

  @Column({
    name: 'stellar_tx_id',
    type: 'varchar',
    length: 128,
    nullable: true,
  })
  @ApiProperty({ nullable: true })
  stellarTxId: string | null;

  @Column({
    name: 'delta_amount_usd',
    type: 'decimal',
    precision: 36,
    scale: 7,
  })
  @ApiProperty({
    description: 'Signed USD balance change for this transaction (7dp)',
    example: '1000.0000000',
  })
  deltaAmountUsd: string;

  @Column({ name: 'delta_tokens', type: 'int' })
  @ApiProperty({
    description: 'Signed token balance change for this transaction',
    example: 100,
  })
  deltaTokens: number;

  @Column({
    name: 'balance_amount_usd',
    type: 'decimal',
    precision: 36,
    scale: 7,
  })
  @ApiProperty({
    description: 'Cumulative investment USD balance after this snapshot (7dp)',
    example: '1000.0000000',
  })
  balanceAmountUsd: string;

  @Column({ name: 'balance_tokens', type: 'int' })
  @ApiProperty({
    description: 'Cumulative token balance after this snapshot',
    example: 100,
  })
  balanceTokens: number;

  @Column({ name: 'reversal_of_snapshot_id', type: 'uuid', nullable: true })
  @ApiProperty({
    description: 'Original snapshot UUID when entryType is REVERSAL',
    nullable: true,
  })
  reversalOfSnapshotId: string | null;

  @Column({
    name: 'previous_snapshot_hash',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  previousSnapshotHash: string | null;

  @Column({ name: 'snapshot_hash', type: 'varchar', length: 64 })
  snapshotHash: string;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @Column({ type: 'jsonb', nullable: true })
  metadata: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
