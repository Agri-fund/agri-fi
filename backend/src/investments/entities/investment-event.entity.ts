import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';

export type InvestmentEventType =
  | 'InvestmentCreated'
  | 'InvestmentActivated'
  | 'InvestmentReleaseStarted'
  | 'InvestmentCompleted'
  | 'InvestmentCancelledByUser'
  | 'InvestmentRefunded'
  | 'InvestmentFailedEscrow';

@Entity('investment_events')
@Index('idx_investment_events_investment_seq', [
  'investmentId',
  'sequenceNumber',
])
export class InvestmentEvent {
  @PrimaryGeneratedColumn('uuid')
  @ApiProperty({ description: 'Event UUID' })
  id: string;

  @Index()
  @Column({ name: 'investment_id' })
  @ApiProperty({ description: 'Target investment UUID' })
  investmentId: string;

  @Column({ name: 'event_type' })
  @ApiProperty({ description: 'Event type name' })
  eventType: InvestmentEventType;

  @Column({ name: 'sequence_number', type: 'int', default: 0 })
  @ApiProperty({
    description:
      'Monotonically increasing per-investment domain sequence number',
    example: 1,
  })
  sequenceNumber: number;

  @Column({ name: 'causation_id', type: 'uuid', nullable: true })
  @ApiProperty({
    description: 'UUID of the preceding event that caused this transition',
    nullable: true,
  })
  causationId: string | null;

  @Column({
    name: 'idempotency_key',
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  @ApiProperty({
    description: 'Optional deduplication key ensuring idempotent event append',
    nullable: true,
  })
  idempotencyKey: string | null;

  @Column({ type: 'jsonb', default: {} })
  @ApiProperty({ description: 'Event payload object' })
  payload: Record<string, any>;

  @Column({ name: 'actor_id', nullable: true })
  @ApiProperty({
    description: 'UUID of user or admin triggering the event',
    nullable: true,
  })
  actorId: string | null;

  @CreateDateColumn({ name: 'occurred_at' })
  @ApiProperty({ description: 'Timestamp when event occurred' })
  occurredAt: Date;
}
