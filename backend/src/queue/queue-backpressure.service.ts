import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { Gauge } from 'prom-client';

export type BackpressureReason =
  | 'stable'
  | 'high_error_rate'
  | 'high_latency'
  | 'recovered'
  | 'override'
  | 'override_expired';

export interface BackpressureOverride {
  prefetch: number;
  reason: string;
  actor: string;
  createdAt: string;
  expiresAt: string;
}

export interface BackpressureAuditEntry {
  at: string;
  action: 'override_set' | 'override_cleared' | 'override_expired' | 'prefetch_adjusted';
  actor?: string;
  reason: string;
  fromPrefetch?: number;
  toPrefetch?: number;
  expiresAt?: string;
}

export interface BackpressureStatus {
  enabled: boolean;
  currentPrefetch: number;
  minPrefetch: number;
  maxPrefetch: number;
  windowMs: number;
  sampleCount: number;
  inFlight: number;
  errorRate: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  lastAdjustmentAt: string | null;
  lastReason: BackpressureReason;
  override: BackpressureOverride | null;
  audit: BackpressureAuditEntry[];
}

interface Sample {
  at: number;
  durationMs: number;
  ok: boolean;
}

@Injectable()
export class QueueBackpressureService {
  private readonly logger = new Logger(QueueBackpressureService.name);
  private readonly samples: Sample[] = [];
  private readonly audit: BackpressureAuditEntry[] = [];
  private readonly maxAuditEntries = 100;

  private readonly enabled: boolean;
  private readonly minPrefetch: number;
  private readonly maxPrefetch: number;
  private readonly windowMs: number;
  private readonly cooldownMs: number;
  private readonly highErrorRate: number;
  private readonly lowErrorRate: number;
  private readonly highLatencyMs: number;
  private readonly lowLatencyMs: number;

  private currentPrefetch: number;
  private inFlight = 0;
  private lastAdjustmentAt: number | null = null;
  private lastReason: BackpressureReason = 'stable';
  private override: BackpressureOverride | null = null;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @InjectMetric('queue_backpressure_prefetch')
    private readonly prefetchGauge?: Gauge<string>,
    @Optional()
    @InjectMetric('queue_backpressure_error_rate')
    private readonly errorRateGauge?: Gauge<string>,
    @Optional()
    @InjectMetric('queue_backpressure_latency_ms')
    private readonly latencyGauge?: Gauge<string>,
    @Optional()
    @InjectMetric('queue_backpressure_inflight')
    private readonly inFlightGauge?: Gauge<string>,
    @Optional()
    @InjectMetric('queue_backpressure_override_active')
    private readonly overrideGauge?: Gauge<string>,
  ) {
    this.enabled = this.config.get<string>('QUEUE_BACKPRESSURE_ENABLED', 'true') !== 'false';
    const configuredMax = Number(
      this.config.get('QUEUE_BACKPRESSURE_MAX_PREFETCH') ??
        this.config.get('RABBITMQ_PREFETCH_COUNT') ??
        10,
    );
    const configuredMin = Number(this.config.get('QUEUE_BACKPRESSURE_MIN_PREFETCH', 1));
    this.maxPrefetch = Math.max(1, configuredMax);
    this.minPrefetch = Math.min(Math.max(1, configuredMin), this.maxPrefetch);
    this.currentPrefetch = this.maxPrefetch;
    this.windowMs = Math.max(1000, Number(this.config.get('QUEUE_BACKPRESSURE_WINDOW_MS', 60000)));
    this.cooldownMs = Math.max(0, Number(this.config.get('QUEUE_BACKPRESSURE_COOLDOWN_MS', 10000)));
    this.highErrorRate = this.clamp01(Number(this.config.get('QUEUE_BACKPRESSURE_ERROR_RATE_HIGH', 0.2)));
    this.lowErrorRate = this.clamp01(Number(this.config.get('QUEUE_BACKPRESSURE_ERROR_RATE_LOW', 0.05)));
    this.highLatencyMs = Math.max(1, Number(this.config.get('QUEUE_BACKPRESSURE_LATENCY_HIGH_MS', 5000)));
    this.lowLatencyMs = Math.max(1, Number(this.config.get('QUEUE_BACKPRESSURE_LATENCY_LOW_MS', 1000)));
    this.syncGauges();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  markStart(): void {
    this.inFlight += 1;
    this.inFlightGauge?.set(this.inFlight);
  }

  record(durationMs: number, ok: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.samples.push({ at: Date.now(), durationMs: Math.max(0, durationMs), ok });
    this.prune();
    this.syncGauges();
  }

  /**
   * Applies adaptive prefetch to the given RMQ channel when needed.
   * Safe to call frequently; it no-ops during cooldown or when unchanged.
   */
  async maybeApply(channel: any): Promise<void> {
    if (!this.enabled || !channel || typeof channel.prefetch !== 'function') return;

    this.expireOverrideIfNeeded();
    const desired = this.computeDesiredPrefetch();
    if (desired === this.currentPrefetch) return;
    if (this.lastAdjustmentAt && Date.now() - this.lastAdjustmentAt < this.cooldownMs) return;

    const previous = this.currentPrefetch;
    await channel.prefetch(desired);
    this.currentPrefetch = desired;
    this.lastAdjustmentAt = Date.now();
    this.lastReason = this.override
      ? 'override'
      : desired < previous
        ? this.pickPressureReason()
        : 'recovered';

    const entry: BackpressureAuditEntry = {
      at: new Date(this.lastAdjustmentAt).toISOString(),
      action: 'prefetch_adjusted',
      reason: this.lastReason,
      fromPrefetch: previous,
      toPrefetch: desired,
    };
    this.pushAudit(entry);
    this.logger.warn(
      {
        fromPrefetch: previous,
        toPrefetch: desired,
        reason: this.lastReason,
        errorRate: this.errorRate(),
        avgLatencyMs: this.avgLatencyMs(),
        inFlight: this.inFlight,
      },
      `Queue backpressure adjusted prefetch ${previous} -> ${desired} (${this.lastReason})`,
    );
    this.syncGauges();
  }

  setOverride(input: {
    prefetch: number;
    durationMs: number;
    reason: string;
    actor: string;
  }): BackpressureOverride {
    const prefetch = this.clampPrefetch(input.prefetch);
    const durationMs = Math.max(1000, Math.floor(input.durationMs));
    const now = Date.now();
    const override: BackpressureOverride = {
      prefetch,
      reason: (input.reason || 'manual override').slice(0, 500),
      actor: (input.actor || 'unknown').slice(0, 200),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + durationMs).toISOString(),
    };
    this.override = override;
    this.lastReason = 'override';
    this.pushAudit({
      at: override.createdAt,
      action: 'override_set',
      actor: override.actor,
      reason: override.reason,
      toPrefetch: prefetch,
      expiresAt: override.expiresAt,
    });
    this.logger.warn(
      { prefetch, actor: override.actor, expiresAt: override.expiresAt, reason: override.reason },
      'Queue backpressure override set',
    );
    this.syncGauges();
    return override;
  }

  clearOverride(actor: string, reason = 'manual clear'): void {
    if (!this.override) return;
    this.override = null;
    this.lastReason = 'override_expired';
    this.pushAudit({
      at: new Date().toISOString(),
      action: 'override_cleared',
      actor: (actor || 'unknown').slice(0, 200),
      reason: reason.slice(0, 500),
    });
    this.syncGauges();
  }

  getStatus(): BackpressureStatus {
    this.expireOverrideIfNeeded();
    this.prune();
    return {
      enabled: this.enabled,
      currentPrefetch: this.currentPrefetch,
      minPrefetch: this.minPrefetch,
      maxPrefetch: this.maxPrefetch,
      windowMs: this.windowMs,
      sampleCount: this.samples.length,
      inFlight: this.inFlight,
      errorRate: this.errorRate(),
      avgLatencyMs: this.avgLatencyMs(),
      p95LatencyMs: this.p95LatencyMs(),
      lastAdjustmentAt: this.lastAdjustmentAt ? new Date(this.lastAdjustmentAt).toISOString() : null,
      lastReason: this.lastReason,
      override: this.override,
      audit: [...this.audit].reverse(),
    };
  }

  private computeDesiredPrefetch(): number {
    if (this.override) return this.clampPrefetch(this.override.prefetch);

    const errorRate = this.errorRate();
    const avgLatency = this.avgLatencyMs();
    const p95Latency = this.p95LatencyMs();
    const pressure = errorRate >= this.highErrorRate || avgLatency >= this.highLatencyMs || p95Latency >= this.highLatencyMs;

    if (pressure) {
      // Reduce concurrency quickly. Severe pressure drops to min.
      const severe = errorRate >= Math.min(0.9, this.highErrorRate * 2) || p95Latency >= this.highLatencyMs * 2;
      if (severe) return this.minPrefetch;
      return Math.max(this.minPrefetch, Math.floor(this.currentPrefetch / 2) || this.minPrefetch);
    }

    const recovered =
      errorRate <= this.lowErrorRate &&
      avgLatency <= this.lowLatencyMs &&
      p95Latency <= this.lowLatencyMs;
    if (recovered && this.currentPrefetch < this.maxPrefetch) {
      return Math.min(this.maxPrefetch, this.currentPrefetch + 1);
    }

    return this.currentPrefetch;
  }

  private pickPressureReason(): BackpressureReason {
    const errorRate = this.errorRate();
    const avgLatency = this.avgLatencyMs();
    const p95Latency = this.p95LatencyMs();
    if (errorRate >= this.highErrorRate) return 'high_error_rate';
    if (avgLatency >= this.highLatencyMs || p95Latency >= this.highLatencyMs) return 'high_latency';
    return 'stable';
  }

  private expireOverrideIfNeeded(): void {
    if (!this.override) return;
    if (Date.now() < Date.parse(this.override.expiresAt)) return;
    const expired = this.override;
    this.override = null;
    this.lastReason = 'override_expired';
    this.pushAudit({
      at: new Date().toISOString(),
      action: 'override_expired',
      actor: expired.actor,
      reason: `override expired: ${expired.reason}`,
    });
    this.logger.log({ actor: expired.actor }, 'Queue backpressure override expired');
    this.syncGauges();
  }

  private prune(): void {
    const cutoff = Date.now() - this.windowMs;
    while (this.samples.length && this.samples[0].at < cutoff) this.samples.shift();
  }

  private errorRate(): number {
    if (this.samples.length === 0) return 0;
    const failures = this.samples.filter((s) => !s.ok).length;
    return failures / this.samples.length;
  }

  private avgLatencyMs(): number {
    if (this.samples.length === 0) return 0;
    const total = this.samples.reduce((sum, s) => sum + s.durationMs, 0);
    return total / this.samples.length;
  }

  private p95LatencyMs(): number {
    if (this.samples.length === 0) return 0;
    const sorted = this.samples.map((s) => s.durationMs).sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return sorted[idx];
  }

  private clampPrefetch(value: number): number {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return this.minPrefetch;
    return Math.min(this.maxPrefetch, Math.max(this.minPrefetch, n));
  }

  private clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.min(1, Math.max(0, value));
  }

  private pushAudit(entry: BackpressureAuditEntry): void {
    this.audit.push(entry);
    if (this.audit.length > this.maxAuditEntries) {
      this.audit.splice(0, this.audit.length - this.maxAuditEntries);
    }
  }

  private syncGauges(): void {
    this.prefetchGauge?.set(this.currentPrefetch);
    this.errorRateGauge?.set(this.errorRate());
    this.latencyGauge?.set(this.avgLatencyMs());
    this.inFlightGauge?.set(this.inFlight);
    this.overrideGauge?.set(this.override ? 1 : 0);
  }
}
