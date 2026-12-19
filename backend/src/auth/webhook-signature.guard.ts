import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';

export const SIGNATURE_HEADER = 'x-webhook-signature';
export const TIMESTAMP_HEADER = 'x-webhook-timestamp';
export const EVENT_ID_HEADER = 'x-webhook-id';
export const DELIVERY_ID_HEADER = 'x-webhook-delivery';

/** Default maximum age of a webhook request in seconds (5 minutes). */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
/** Default maximum future clock skew tolerated in seconds (1 minute). */
export const DEFAULT_WEBHOOK_MAX_FUTURE_SKEW_SECONDS = 60;
/** Default TTL for processed event IDs in the replay cache (10 minutes). */
export const DEFAULT_WEBHOOK_REPLAY_TTL_SECONDS = 600;
/** Upper bound on in-memory replay cache entries to prevent unbounded growth. */
const MAX_IN_MEMORY_REPLAY_ENTRIES = 100_000;

export const WEBHOOK_REPLAY_STORE = 'WEBHOOK_REPLAY_STORE';

export interface WebhookReplayStore {
  /**
   * Atomically marks `eventId` as seen for `ttlSeconds`.
   * Returns `true` if the event ID is new and was recorded; `false` if it was
   * already seen within its TTL window (replay).
   */
  markIfNew(eventId: string, ttlSeconds: number): Promise<boolean> | boolean;
}

/**
 * In-memory TTL replay store used when no distributed store (e.g. Redis) is
 * injected. Automatically evicts expired entries and caps total size.
 */
export class InMemoryWebhookReplayStore implements WebhookReplayStore {
  private readonly seen = new Map<string, number>();

  constructor(private readonly nowMs: () => number = () => Date.now()) {}

  markIfNew(eventId: string, ttlSeconds: number): boolean {
    const now = this.nowMs();
    this.pruneExpired(now);

    const existingExpiry = this.seen.get(eventId);
    if (existingExpiry !== undefined && existingExpiry > now) {
      return false;
    }

    if (this.seen.size >= MAX_IN_MEMORY_REPLAY_ENTRIES) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        this.seen.delete(oldestKey);
      }
    }

    this.seen.set(eventId, now + ttlSeconds * 1000);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }

  private pruneExpired(now: number): void {
    for (const [id, expiresAt] of this.seen.entries()) {
      if (expiresAt <= now) {
        this.seen.delete(id);
      }
    }
  }
}

/** Computes the lowercase hex SHA-256 digest of the raw request bytes. */
export function computeWebhookBodyDigest(rawBody: Buffer | string): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

/**
 * Computes the canonical HMAC-SHA256 webhook signature bound to both the
 * request timestamp and the SHA-256 digest of the raw body:
 *
 *   HMAC-SHA256(secret, `${timestamp}.${sha256(rawBody)}`)
 */
export function computeWebhookSignature(
  rawBody: Buffer | string,
  timestamp: number | string,
  secret: string,
): string {
  const bodyDigest = computeWebhookBodyDigest(rawBody);
  return createHmac('sha256', secret)
    .update(`${timestamp}.${bodyDigest}`)
    .digest('hex');
}

/**
 * Guard that verifies HMAC-SHA256 signatures, timestamp freshness, clock skew
 * limits, and event-ID replay protection on incoming webhook requests.
 *
 * Required headers:
 * - `x-webhook-timestamp`: Unix epoch timestamp in seconds (positive integer).
 * - `x-webhook-signature`: lowercase hex digest of
 *     `HMAC-SHA256(WEBHOOK_SECRET, "${timestamp}.${sha256(rawBody)}")`.
 * - `x-webhook-id` (or `x-webhook-delivery`, or JSON body `id` / `eventId`):
 *     unique event identifier used for replay deduplication.
 *
 * Freshness & clock skew limits (configurable via env):
 * - `WEBHOOK_TOLERANCE_SECONDS` (default: 300s / 5 min): maximum past age.
 * - `WEBHOOK_MAX_FUTURE_SKEW_SECONDS` (default: 60s / 1 min): maximum allowed
 *   future clock drift from sender clocks.
 * - `WEBHOOK_REPLAY_TTL_SECONDS` (default: 600s / 10 min): minimum retention
 *   window for seen event IDs (always at least tolerance + future skew).
 *
 * Requires the NestJS app to be bootstrapped with `{ rawBody: true }` so
 * that `req.rawBody` is populated before JSON parsing.
 */
@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  private readonly replayStore: WebhookReplayStore;
  private readonly nowMs: () => number;

  constructor(
    @Optional()
    @Inject(WEBHOOK_REPLAY_STORE)
    replayStore?: WebhookReplayStore,
    @Optional() nowMs?: () => number,
  ) {
    this.nowMs = nowMs ?? (() => Date.now());
    this.replayStore =
      replayStore ?? new InMemoryWebhookReplayStore(this.nowMs);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RawBodyRequest<Request>>();

    const secret = process.env.WEBHOOK_SECRET;
    if (!secret) {
      throw new UnauthorizedException('Webhook secret is not configured.');
    }

    const incomingSignature = this.extractSingleHeader(req, SIGNATURE_HEADER);
    if (!incomingSignature) {
      throw new UnauthorizedException(
        `Missing required header: ${SIGNATURE_HEADER}`,
      );
    }

    if (!/^[a-f0-9]{64}$/i.test(incomingSignature)) {
      throw new UnauthorizedException('Malformed webhook signature header.');
    }

    const rawTimestamp = this.extractSingleHeader(req, TIMESTAMP_HEADER);
    if (!rawTimestamp) {
      throw new UnauthorizedException(
        `Missing required header: ${TIMESTAMP_HEADER}`,
      );
    }

    const timestamp = this.parseTimestamp(rawTimestamp);
    const { toleranceSeconds, maxFutureSkewSeconds, replayTtlSeconds } =
      this.getWindowConfig();

    const nowSeconds = Math.floor(this.nowMs() / 1000);
    if (nowSeconds - timestamp > toleranceSeconds) {
      throw new UnauthorizedException(
        `Webhook timestamp is outside the allowed freshness window (${toleranceSeconds}s).`,
      );
    }
    if (timestamp - nowSeconds > maxFutureSkewSeconds) {
      throw new UnauthorizedException(
        `Webhook timestamp exceeds allowed future clock skew (${maxFutureSkewSeconds}s).`,
      );
    }

    const rawBody = this.resolveRawBody(req);
    if (!rawBody) {
      throw new UnauthorizedException(
        'Request body is empty or was parsed before signature verification. ' +
          'Ensure the application is bootstrapped with rawBody: true.',
      );
    }

    const eventId = this.resolveEventId(req, rawBody);
    if (!eventId) {
      throw new UnauthorizedException(
        `Missing required webhook event identifier (${EVENT_ID_HEADER} header or body id).`,
      );
    }

    const expected = computeWebhookSignature(rawBody, timestamp, secret);
    const expectedBuf = Buffer.from(expected, 'utf8');
    const incomingBuf = Buffer.from(incomingSignature.toLowerCase(), 'utf8');

    if (
      expectedBuf.length !== incomingBuf.length ||
      !timingSafeEqual(expectedBuf, incomingBuf)
    ) {
      throw new UnauthorizedException('Webhook signature mismatch.');
    }

    // Record the event ID only after cryptographic verification succeeds so
    // unauthenticated callers cannot poison the replay cache.
    const effectiveTtl = Math.max(
      replayTtlSeconds,
      toleranceSeconds + maxFutureSkewSeconds,
    );
    const isNew = await this.replayStore.markIfNew(eventId, effectiveTtl);
    if (!isNew) {
      throw new UnauthorizedException(
        `Webhook replay detected for event ID "${eventId}".`,
      );
    }

    return true;
  }

  private extractSingleHeader(
    req: RawBodyRequest<Request>,
    name: string,
  ): string | null {
    const value = req.headers?.[name];
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private parseTimestamp(raw: string): number {
    if (!/^\d+$/.test(raw)) {
      throw new UnauthorizedException(
        `Malformed ${TIMESTAMP_HEADER} header: expected Unix epoch seconds.`,
      );
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new UnauthorizedException(
        `Malformed ${TIMESTAMP_HEADER} header: timestamp must be a positive integer.`,
      );
    }
    return parsed;
  }

  private getWindowConfig(): {
    toleranceSeconds: number;
    maxFutureSkewSeconds: number;
    replayTtlSeconds: number;
  } {
    return {
      toleranceSeconds: this.parsePositiveEnvInt(
        process.env.WEBHOOK_TOLERANCE_SECONDS,
        DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
      ),
      maxFutureSkewSeconds: this.parsePositiveEnvInt(
        process.env.WEBHOOK_MAX_FUTURE_SKEW_SECONDS,
        DEFAULT_WEBHOOK_MAX_FUTURE_SKEW_SECONDS,
      ),
      replayTtlSeconds: this.parsePositiveEnvInt(
        process.env.WEBHOOK_REPLAY_TTL_SECONDS,
        DEFAULT_WEBHOOK_REPLAY_TTL_SECONDS,
      ),
    };
  }

  private parsePositiveEnvInt(
    raw: string | undefined,
    fallback: number,
  ): number {
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
    return parsed;
  }

  /**
   * Resolves the unique event identifier for replay deduplication.
   * Prefers `x-webhook-id`, then `x-webhook-delivery`, then JSON payload `id`
   * or `eventId`.
   */
  private resolveEventId(
    req: RawBodyRequest<Request>,
    rawBody: Buffer,
  ): string | null {
    const headerId =
      this.extractSingleHeader(req, EVENT_ID_HEADER) ??
      this.extractSingleHeader(req, DELIVERY_ID_HEADER);
    if (headerId) {
      if (headerId.length > 256 || /[\r\n]/.test(headerId)) {
        throw new UnauthorizedException('Malformed webhook event ID header.');
      }
      return headerId;
    }

    try {
      const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const candidate = record.id ?? record.eventId;
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          return candidate.trim();
        }
      }
    } catch {
      // Non-JSON body without an explicit event ID header is rejected below.
    }

    return null;
  }

  /**
   * Returns the exact request bytes the signature covers.
   *
   * `req.rawBody` is populated by Nest's raw-body support and is always the
   * preferred source. `req.body` is only used when it is still an untouched
   * `Buffer`/string (no JSON parser has run over it).
   */
  private resolveRawBody(req: RawBodyRequest<Request>): Buffer | null {
    const rawBody = req.rawBody;
    if (rawBody && rawBody.length > 0) {
      return Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
    }

    const body: unknown = req.body;
    if (Buffer.isBuffer(body) && body.length > 0) {
      return body;
    }
    if (typeof body === 'string' && body.length > 0) {
      return Buffer.from(body, 'utf8');
    }

    return null;
  }
}
