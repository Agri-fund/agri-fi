import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

export type InvoiceStatus = 'issued' | 'voided';

@Entity('invoices')
@Index('UQ_invoices_env_number', ['environment', 'invoiceNumber'], {
  unique: true,
})
@Index(
  'UQ_invoices_env_prefix_seq',
  ['environment', 'prefix', 'sequenceNumber'],
  {
    unique: true,
  },
)
@Index(
  'UQ_invoices_env_payment_dist',
  ['environment', 'paymentDistributionId'],
  {
    unique: true,
  },
)
export class Invoice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 32 })
  environment: string;

  @Column({ type: 'varchar', length: 32, default: 'INV' })
  prefix: string;

  @Column({ name: 'sequence_number', type: 'bigint' })
  sequenceNumber: number;

  @Column({ name: 'invoice_number', type: 'varchar', length: 64 })
  invoiceNumber: string;

  @Column({ name: 'payment_distribution_id', type: 'uuid' })
  paymentDistributionId: string;

  @Column({ name: 'investor_id', type: 'uuid' })
  investorId: string;

  @Column({ name: 'trade_deal_id', type: 'uuid' })
  tradeDealId: string;

  @Column({ name: 'amount_usd', type: 'decimal', precision: 18, scale: 2 })
  amountUsd: string;

  @Column({
    name: 'platform_fee_usd',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: '0.00',
  })
  platformFeeUsd: string;

  @Column({ name: 'net_amount_usd', type: 'decimal', precision: 18, scale: 2 })
  netAmountUsd: string;

  @Column({ type: 'varchar', length: 10, default: 'USD' })
  currency: string;

  @Column({ type: 'varchar', length: 24, default: 'issued' })
  status: InvoiceStatus;

  @Column({ name: 'void_reason', type: 'text', nullable: true })
  voidReason: string | null;

  @Column({
    name: 'issued_at',
    type: 'timestamp with time zone',
    default: () => 'CURRENT_TIMESTAMP',
  })
  issuedAt: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
