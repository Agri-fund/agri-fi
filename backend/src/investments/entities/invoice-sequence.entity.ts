import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('invoice_sequences')
@Index('UQ_invoice_sequences_env_prefix', ['environment', 'prefix'], {
  unique: true,
})
export class InvoiceSequence {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 32 })
  environment: string;

  @Column({ type: 'varchar', length: 32, default: 'INV' })
  prefix: string;

  @Column({ name: 'last_value', type: 'bigint', default: 0 })
  lastValue: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
