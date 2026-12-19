import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

export type NotificationChannel = 'email' | 'sms' | 'push' | 'in_app';
export type NotificationDeliveryStatus = 'pending' | 'delivered' | 'failed';

@Entity('notification_delivery_audits')
@Index(
  'UQ_notification_delivery_audits_deduplication_key',
  ['deduplicationKey'],
  {
    unique: true,
  },
)
export class NotificationDeliveryAudit {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'deduplication_key', type: 'varchar', length: 160 })
  deduplicationKey: string;

  @Column({ type: 'varchar', length: 32 })
  channel: NotificationChannel;

  @Column({ type: 'varchar', length: 320 })
  recipient: string;

  @Column({ name: 'event_type', type: 'varchar', length: 120 })
  eventType: string;

  @Column({ name: 'provider_idempotency_key', type: 'varchar', length: 160 })
  providerIdempotencyKey: string;

  @Column({ type: 'varchar', length: 24, default: 'pending' })
  status: NotificationDeliveryStatus;

  @Column({ name: 'attempt_count', type: 'int', default: 1 })
  attemptCount: number;

  @Column({ name: 'suppressed_count', type: 'int', default: 0 })
  suppressedCount: number;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  @Column({
    name: 'delivered_at',
    type: 'timestamp with time zone',
    nullable: true,
  })
  deliveredAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
