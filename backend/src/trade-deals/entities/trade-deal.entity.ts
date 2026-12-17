import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  CreateDateColumn,
  DeleteDateColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { ApiProperty } from '@nestjs/swagger';
import { Exclude } from 'class-transformer';
import { User } from '../../auth/entities/user.entity';
import { Document } from './document.entity';
import { Investment } from '../../investments/entities/investment.entity';
import { PriceNegotiation } from './price-negotiation.entity';
import type { AccreditationTier } from '../../auth/entities/user.entity';

export type TradeDealStatus =
  | 'draft'
  | 'open'
  | 'funded'
  | 'delivered'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'expired'
  | 'DISPUTED';

export type SettlementStatus =
  | 'pending'
  | 'settling'
  | 'settled'
  | 'settlement_failed';

@Entity('trade_deals')
@Index(['farmerId', 'status'])
@Index(['traderId', 'status'])
export class TradeDeal {
  @PrimaryGeneratedColumn('uuid')
  @ApiProperty({
    description: 'Unique trade deal identifier (UUID)',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  })
  id: string;

  @Column()
  @ApiProperty({
    description: 'Commodity name',
    example: 'Cocoa',
  })
  commodity: string;

  @Column({ nullable: true })
  @ApiProperty({
    description: 'Human-readable deal title',
    nullable: true,
    example: 'Premium Maize — Kenya 2026',
  })
  title: string | null;

  @Column({ type: 'text', nullable: true })
  @ApiProperty({
    description: 'Deal description for marketplace display',
    nullable: true,
  })
  description: string | null;

  @Column({ name: 'short_description', type: 'text', nullable: true })
  @ApiProperty({
    description: 'Short summary of the deal',
    required: false,
    nullable: true,
  })
  shortDescription: string | null;

  @Column({ name: 'long_description', type: 'text', nullable: true })
  @ApiProperty({
    description: 'Long-form story and impact description',
    required: false,
    nullable: true,
  })
  longDescription: string | null;

  @Column({ type: 'text', nullable: true })
  @ApiProperty({
    description: 'Country of origin',
    required: false,
    nullable: true,
    example: 'Nigeria',
  })
  country: string | null;

  @Column({ type: 'text', nullable: true })
  @ApiProperty({
    description: 'Region or state for the farm location',
    required: false,
    nullable: true,
    example: 'Ogun',
  })
  region: string | null;

  @Column({ type: 'decimal', precision: 36, scale: 7 })
  @ApiProperty({
    description: 'Quantity of the commodity',
    example: '1000.00',
  })
  quantity: number;

  @Column({ name: 'quantity_unit', default: 'kg' })
  @ApiProperty({
    description: 'Unit of measurement',
    enum: ['kg', 'tons'],
    example: 'kg',
  })
  quantityUnit: string;

  @Column({ name: 'total_value', type: 'decimal', precision: 36, scale: 7 })
  @ApiProperty({
    description: 'Total deal value in USD',
    example: '50000.00',
  })
  totalValue: number;

  @Column({
    name: 'display_currency',
    type: 'varchar',
    length: 3,
    default: 'USD',
  })
  @ApiProperty({
    description:
      'Display currency (GHS, KES, NGN or USD); amounts are stored in USD',
    example: 'GHS',
  })
  displayCurrency: string;

  @Column({
    name: 'fx_rate_at_creation',
    type: 'decimal',
    precision: 20,
    scale: 8,
    default: 1,
  })
  @ApiProperty({
    description: 'Units of display_currency per 1 USD at deal creation',
    example: '15.20000000',
  })
  fxRateAtCreation: number;

  @Column({
    name: 'expected_roi',
    type: 'decimal',
    precision: 6,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Expected annual ROI percentage',
    required: false,
    nullable: true,
    example: 24.5,
  })
  expectedRoi: number | null;

  @Column({ name: 'duration_days', type: 'integer', nullable: true })
  @ApiProperty({
    description: 'Expected deal duration in days',
    required: false,
    nullable: true,
    example: 180,
  })
  durationDays: number | null;

  @Column({
    name: 'min_investment_lot',
    type: 'decimal',
    precision: 18,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Minimum investment amount',
    required: false,
    nullable: true,
    example: '250.00',
  })
  minInvestmentLot: number | null;

  @Column({ name: 'token_count' })
  @ApiProperty({
    description: 'Total tokens issued for this deal',
    example: 5000,
  })
  tokenCount: number;

  @Column({ name: 'token_symbol', unique: true })
  @ApiProperty({
    description: 'Unique token symbol for Stellar asset',
    example: 'COCOA-001',
  })
  tokenSymbol: string;

  @Index()
  @Column({
    type: 'text',
    default: 'draft',
  })
  @Index('IDX_trade_deals_status')
  @ApiProperty({
    description: 'Current deal status',
    enum: [
      'draft',
      'open',
      'funded',
      'delivered',
      'completed',
      'failed',
      'canceled',
      'expired',
      'DISPUTED',
    ],
    example: 'open',
  })
  status: TradeDealStatus;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'farmer_id' })
  farmer: User;

  @Index()
  @Column({ name: 'farmer_id' })
  @ApiProperty({
    description: 'Farmer user UUID',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  })
  farmerId: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'trader_id' })
  trader: User;

  @Index()
  @Column({ name: 'trader_id' })
  @ApiProperty({
    description: 'Trader user UUID',
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  })
  traderId: string;

  @Column({ name: 'escrow_public_key', nullable: true })
  @ApiProperty({
    description: 'Stellar escrow account public key',
    nullable: true,
    example: 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37',
  })
  escrowPublicKey: string | null;

  @Exclude()
  @Column({ name: 'escrow_secret_key', nullable: true })
  escrowSecretKey: string | null;

  @Column({ name: 'issuer_public_key', nullable: true })
  @ApiProperty({
    description: 'Stellar token issuer public key',
    nullable: true,
    example: 'GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37',
  })
  issuerPublicKey: string | null;

  @Exclude()
  @Column({ name: 'issuer_secret_key', nullable: true })
  issuerSecretKey: string | null;

  @Column({
    name: 'total_invested',
    type: 'decimal',
    precision: 36,
    scale: 7,
    default: 0,
  })
  @ApiProperty({
    description: 'Total amount invested in USD',
    example: '25000.00',
  })
  totalInvested: number;

  @Column({ name: 'delivery_date', type: 'date' })
  @ApiProperty({
    description:
      "Expected delivery date (YYYY-MM-DD format). This is a date-only value representing a calendar day in the deal location's timezone, not a specific instant in time. When comparing with timestamps in code, always convert to UTC boundaries using date-utils.ts utilities to ensure consistent timezone handling across DST transitions.",
    example: '2024-06-15',
  })
  deliveryDate: Date;

  @Column({ name: 'farm_location', nullable: true })
  @ApiProperty({
    description: 'Textual farm location description',
    required: false,
    nullable: true,
  })
  farmLocation: string | null;

  @Column({
    name: 'farm_latitude',
    type: 'decimal',
    precision: 10,
    scale: 6,
    nullable: true,
  })
  farmLatitude: number | null;

  @Column({
    name: 'farm_longitude',
    type: 'decimal',
    precision: 10,
    scale: 6,
    nullable: true,
  })
  farmLongitude: number | null;

  @Column({ name: 'farm_photos', type: 'jsonb', default: () => "'[]'" })
  farmPhotos: Array<{
    name: string;
    size: number;
    type: string;
    previewUrl?: string | null;
  }>;

  @Column({
    name: 'supporting_documents',
    type: 'jsonb',
    default: () => "'[]'",
  })
  supportingDocuments: Array<{
    name: string;
    type: string;
    category: string;
  }>;

  @Column({ name: 'logistics_plan', type: 'jsonb', default: () => "'[]'" })
  logisticsPlan: Array<{
    milestone: string;
    timeline: string;
    owner: string;
  }>;

  @Column({ name: 'stellar_asset_tx_id', nullable: true })
  @ApiProperty({
    description: 'Stellar transaction ID for token issuance',
    nullable: true,
    example: 'a1b2c3d4e5f67890abcdef1234567890abcdef1234567890abcdef1234567890',
  })
  stellarAssetTxId: string | null;

  @Column({ name: 'soroban_campaign_contract_id', nullable: true })
  @ApiProperty({
    description: 'Soroban FarmCampaign smart contract address for this deal',
    nullable: true,
    example: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
  })
  sorobanCampaignContractId: string | null;

  @Column({ name: 'soroban_factory_tx_hash', nullable: true })
  @ApiProperty({
    description: 'Soroban tx hash from ProjectFactory registration',
    nullable: true,
  })
  sorobanFactoryTxHash: string | null;

  @OneToMany(() => Document, (document) => document.tradeDeal)
  documents: Document[];

  @OneToMany(() => PriceNegotiation, (neg) => neg.deal)
  priceNegotiations: PriceNegotiation[];

  @OneToMany(() => Investment, (investment) => investment.tradeDeal)
  investments: Investment[];

  @CreateDateColumn({ name: 'created_at' })
  @ApiProperty({
    description: 'Deal creation timestamp',
    example: '2024-01-15T10:30:00Z',
  })
  createdAt: Date;

  /**
   * Soft-delete timestamp. When set, the record is considered deleted and
   * TypeORM will automatically exclude it from standard queries.
   * Use repository.softDelete() / restore() to manage this field.
   */
  @DeleteDateColumn({ name: 'deleted_at', nullable: true })
  @ApiProperty({
    description: 'Soft-delete timestamp; null means the deal is active',
    nullable: true,
    example: null,
  })
  deletedAt: Date | null;

  @Column({ name: 'app_trace_id', nullable: true })
  @ApiProperty({
    description: 'Application-generated trace ID for authorized updates',
    example: 'app-1234567890abcdef',
    required: false,
    nullable: true,
  })
  appTraceId: string | null;

  // #828 — Risk scoring
  @Column({
    name: 'risk_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Composite risk score (0-100, higher = riskier)',
    nullable: true,
    example: 42.5,
  })
  riskScore: number | null;

  @Column({ name: 'risk_rating', type: 'varchar', length: 16, nullable: true })
  @ApiProperty({
    description: 'Risk rating derived from risk_score',
    enum: ['Low', 'Medium', 'High', 'Very High'],
    nullable: true,
    example: 'Medium',
  })
  riskRating: string | null;

  @Column({ name: 'risk_breakdown', type: 'simple-json', nullable: true })
  @ApiProperty({
    description: 'Per-dimension risk score breakdown',
    nullable: true,
  })
  riskBreakdown: Record<string, number> | null;

  // #835 — Fractional investment lot sizing
  @Column({
    name: 'min_lot_size',
    type: 'decimal',
    precision: 36,
    scale: 7,
    default: 1,
  })
  @ApiProperty({
    description: 'Minimum investment amount in USD for this deal',
    example: 50,
  })
  minLotSize: number;

  @Column({
    name: 'lot_step',
    type: 'decimal',
    precision: 36,
    scale: 7,
    default: 1,
  })
  @ApiProperty({
    description:
      'Investment increment in USD above the minimum (amount - min_lot_size) must be a multiple of lot_step',
    example: 10,
  })
  lotStep: number;

  @Column({
    name: 'milestone_release_pct',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 0,
  })
  @ApiProperty({
    description:
      'Percentage of 98% escrow pool to release per completed milestone (0 = release at completion only)',
    example: 20,
  })
  milestoneReleasePct: number;

  @Column({
    name: 'settlement_status',
    type: 'varchar',
    length: 32,
    default: 'pending',
  })
  @ApiProperty({
    description: 'On-chain settlement status (#899)',
    enum: ['pending', 'settling', 'settled', 'settlement_failed'],
    example: 'pending',
  })
  settlementStatus: SettlementStatus;

  @Column({ name: 'settlement_tx_hash', nullable: true })
  @ApiProperty({
    description: 'Stellar transaction hash for on-chain settlement',
    nullable: true,
  })
  settlementTxHash: string | null;

  @Column({
    name: 'settlement_harvest_amount',
    type: 'decimal',
    precision: 18,
    scale: 7,
    nullable: true,
  })
  settlementHarvestAmount: number | null;

  @Column({ name: 'settlement_quality_grade', type: 'int', nullable: true })
  settlementQualityGrade: number | null;

  @Column({ name: 'settled_at', type: 'timestamptz', nullable: true })
  settledAt: Date | null;

  // #902 — Minimum accreditation tier required to invest in this deal
  @Column({
    name: 'minimum_tier',
    type: 'varchar',
    default: 'retail',
  })
  @ApiProperty({
    description: 'Minimum investor accreditation tier required to invest',
    enum: ['retail', 'accredited', 'institutional'],
    example: 'retail',
  })
  minimumTier: AccreditationTier;

  // ESG scoring (#1012)
  @Column({
    name: 'esg_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Composite ESG score (0-100)',
    nullable: true,
    example: 85.5,
  })
  esgScore: number | null;

  @Column({
    name: 'environmental_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Environmental pillar sub-score (0-100)',
    nullable: true,
  })
  environmentalScore: number | null;

  @Column({
    name: 'social_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Social pillar sub-score (0-100)',
    nullable: true,
  })
  socialScore: number | null;

  @Column({
    name: 'governance_score',
    type: 'decimal',
    precision: 5,
    scale: 2,
    nullable: true,
  })
  @ApiProperty({
    description: 'Governance pillar sub-score (0-100)',
    nullable: true,
  })
  governanceScore: number | null;

  @Column({ name: 'esg_rating', type: 'varchar', length: 16, nullable: true })
  @ApiProperty({
    description: 'Letter rating tier (AAA through CCC)',
    nullable: true,
    example: 'AAA',
  })
  esgRating: string | null;

  @Column({ name: 'esg_breakdown', type: 'simple-json', nullable: true })
  @ApiProperty({
    description: 'Detailed ESG sub-score questionnaire response breakdown',
    nullable: true,
  })
  esgBreakdown: Record<string, any> | null;

  @Column({
    name: 'esg_status',
    type: 'varchar',
    length: 32,
    default: 'unassessed',
  })
  @ApiProperty({
    description: 'ESG review lifecycle status',
    enum: ['unassessed', 'pending_review', 'approved', 'rejected'],
    default: 'unassessed',
  })
  esgStatus: string;

  @Column({ name: 'esg_reviewed_by', type: 'uuid', nullable: true })
  esgReviewedBy: string | null;

  @Column({ name: 'esg_reviewed_at', type: 'timestamptz', nullable: true })
  esgReviewedAt: Date | null;

  @Column({ name: 'esg_review_notes', type: 'text', nullable: true })
  esgReviewNotes: string | null;
}
