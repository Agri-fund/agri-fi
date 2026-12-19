import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import {
  computeWebhookBodyDigest,
  computeWebhookSignature,
  DEFAULT_WEBHOOK_MAX_FUTURE_SKEW_SECONDS,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  InMemoryWebhookReplayStore,
  WebhookSignatureGuard,
} from './webhook-signature.guard';

const SECRET = 'test-webhook-secret';
const RAW_BODY = '{"event":"payment.callback","id":"evt_123","amount":"10.00"}';
const BASE_NOW_MS = 1_750_000_000_000;
const BASE_TIMESTAMP = Math.floor(BASE_NOW_MS / 1000);

function signedHeaders(
  body: Buffer | string,
  opts: {
    timestamp?: number | string;
    eventId?: string | null;
    secret?: string;
    signature?: string;
  } = {},
): Record<string, string> {
  const timestamp = opts.timestamp ?? BASE_TIMESTAMP;
  const secret = opts.secret ?? SECRET;
  const signature =
    opts.signature ?? computeWebhookSignature(body, timestamp, secret);
  const headers: Record<string, string> = {
    'x-webhook-signature': signature,
    'x-webhook-timestamp': String(timestamp),
  };
  if (opts.eventId !== null) {
    headers['x-webhook-id'] = opts.eventId ?? 'evt_header_1';
  }
  return headers;
}

function contextFor(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe('WebhookSignatureGuard', () => {
  let guard: WebhookSignatureGuard;
  let replayStore: InMemoryWebhookReplayStore;
  let nowMs: number;
  const originalSecret = process.env.WEBHOOK_SECRET;
  const originalTolerance = process.env.WEBHOOK_TOLERANCE_SECONDS;
  const originalFutureSkew = process.env.WEBHOOK_MAX_FUTURE_SKEW_SECONDS;
  const originalReplayTtl = process.env.WEBHOOK_REPLAY_TTL_SECONDS;

  beforeEach(() => {
    nowMs = BASE_NOW_MS;
    replayStore = new InMemoryWebhookReplayStore(() => nowMs);
    guard = new WebhookSignatureGuard(replayStore, () => nowMs);
    process.env.WEBHOOK_SECRET = SECRET;
    delete process.env.WEBHOOK_TOLERANCE_SECONDS;
    delete process.env.WEBHOOK_MAX_FUTURE_SKEW_SECONDS;
    delete process.env.WEBHOOK_REPLAY_TTL_SECONDS;
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.WEBHOOK_SECRET;
    else process.env.WEBHOOK_SECRET = originalSecret;

    if (originalTolerance === undefined)
      delete process.env.WEBHOOK_TOLERANCE_SECONDS;
    else process.env.WEBHOOK_TOLERANCE_SECONDS = originalTolerance;

    if (originalFutureSkew === undefined)
      delete process.env.WEBHOOK_MAX_FUTURE_SKEW_SECONDS;
    else process.env.WEBHOOK_MAX_FUTURE_SKEW_SECONDS = originalFutureSkew;

    if (originalReplayTtl === undefined)
      delete process.env.WEBHOOK_REPLAY_TTL_SECONDS;
    else process.env.WEBHOOK_REPLAY_TTL_SECONDS = originalReplayTtl;
  });

  describe('signature binding (timestamp + body digest)', () => {
    it('accepts a fresh signature computed over timestamp and SHA-256 body digest', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_fresh_1' }),
        rawBody: Buffer.from(RAW_BODY),
        body: { event: 'payment.callback' },
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });

    it('rejects a modified body whose digest no longer matches the signature', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_mod_1' }),
        // Same JSON, different bytes (whitespace inserted by a proxy).
        rawBody: Buffer.from(
          '{"event": "payment.callback", "id": "evt_123", "amount": "10.00"}',
        ),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /signature mismatch/i,
      );
    });

    it('rejects when the timestamp header is modified after signing', async () => {
      const sig = computeWebhookSignature(RAW_BODY, BASE_TIMESTAMP, SECRET);
      const request = {
        headers: {
          'x-webhook-signature': sig,
          'x-webhook-timestamp': String(BASE_TIMESTAMP - 1),
          'x-webhook-id': 'evt_ts_mod',
        },
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /signature mismatch/i,
      );
    });

    it('rejects a legacy raw-body-only signature without timestamp + digest binding', async () => {
      const digestOnly = computeWebhookBodyDigest(RAW_BODY);
      const request = {
        headers: {
          'x-webhook-signature': digestOnly,
          'x-webhook-timestamp': String(BASE_TIMESTAMP),
          'x-webhook-id': 'evt_legacy',
        },
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /signature mismatch/i,
      );
    });

    it('prefers req.rawBody over a parsed req.body', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_raw_pref' }),
        rawBody: Buffer.from(RAW_BODY),
        body: JSON.parse(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });
  });

  describe('freshness window and clock skew limits', () => {
    it('accepts requests at the exact edge of the freshness window', async () => {
      const edgeTs = BASE_TIMESTAMP - DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
      const request = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: edgeTs,
          eventId: 'evt_edge_past',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });

    it('rejects old/stale requests outside the configured freshness window', async () => {
      const staleTs = BASE_TIMESTAMP - DEFAULT_WEBHOOK_TOLERANCE_SECONDS - 1;
      const request = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: staleTs,
          eventId: 'evt_stale',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /freshness window/i,
      );
    });

    it('respects custom WEBHOOK_TOLERANCE_SECONDS', async () => {
      process.env.WEBHOOK_TOLERANCE_SECONDS = '30';
      const staleTs = BASE_TIMESTAMP - 31;
      const request = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: staleTs,
          eventId: 'evt_custom_tol',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /freshness window \(30s\)/i,
      );
    });

    it('accepts requests within allowed future clock skew', async () => {
      const futureTs = BASE_TIMESTAMP + DEFAULT_WEBHOOK_MAX_FUTURE_SKEW_SECONDS;
      const request = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: futureTs,
          eventId: 'evt_future_ok',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });

    it('rejects requests exceeding allowed future clock skew', async () => {
      const tooFutureTs =
        BASE_TIMESTAMP + DEFAULT_WEBHOOK_MAX_FUTURE_SKEW_SECONDS + 1;
      const request = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: tooFutureTs,
          eventId: 'evt_future_bad',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /future clock skew/i,
      );
    });
  });

  describe('replay protection (event ID deduplication)', () => {
    it('rejects a replayed event ID within the TTL window', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_replay_1' }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /replay detected/i,
      );
    });

    it('deduplicates using JSON body id when x-webhook-id header is omitted', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: null }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /replay detected/i,
      );
    });

    it('does not poison the replay store when a forged signature uses a valid event ID', async () => {
      const forged = {
        headers: signedHeaders(RAW_BODY, {
          eventId: 'evt_unpoisoned',
          secret: 'wrong-secret',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };
      await expect(guard.canActivate(contextFor(forged))).rejects.toThrow(
        /signature mismatch/i,
      );

      const legitimate = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_unpoisoned' }),
        rawBody: Buffer.from(RAW_BODY),
      };
      await expect(guard.canActivate(contextFor(legitimate))).resolves.toBe(
        true,
      );
    });

    it('allows an event ID again only after its replay TTL has expired (with a fresh timestamp)', async () => {
      process.env.WEBHOOK_REPLAY_TTL_SECONDS = '600';
      const first = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_ttl_1' }),
        rawBody: Buffer.from(RAW_BODY),
      };
      await expect(guard.canActivate(contextFor(first))).resolves.toBe(true);

      // Advance clock past 600s TTL
      nowMs += 601_000;
      const newTs = Math.floor(nowMs / 1000);
      const afterExpiry = {
        headers: signedHeaders(RAW_BODY, {
          timestamp: newTs,
          eventId: 'evt_ttl_1',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };
      await expect(guard.canActivate(contextFor(afterExpiry))).resolves.toBe(
        true,
      );
    });
  });

  describe('req.body fallback (no rawBody)', () => {
    it('accepts a Buffer body when rawBody is absent', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_buf_1' }),
        body: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });

    it('accepts a string body when rawBody is absent', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_str_1' }),
        body: RAW_BODY,
      };

      await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    });
  });

  describe('malformed events and missing configuration', () => {
    it('rejects when WEBHOOK_SECRET is not configured', async () => {
      delete process.env.WEBHOOK_SECRET;
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_nosec' }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /secret is not configured/i,
      );
    });

    it('rejects when signature header is missing', async () => {
      const request = {
        headers: {
          'x-webhook-timestamp': String(BASE_TIMESTAMP),
          'x-webhook-id': 'evt_nosig',
        },
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /Missing required header: x-webhook-signature/,
      );
    });

    it('rejects malformed non-hex or wrong-length signatures', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, {
          signature: 'not-a-valid-hex-digest',
          eventId: 'evt_badsig',
        }),
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /Malformed webhook signature/i,
      );
    });

    it('rejects when timestamp header is missing', async () => {
      const request = {
        headers: {
          'x-webhook-signature': computeWebhookSignature(
            RAW_BODY,
            BASE_TIMESTAMP,
            SECRET,
          ),
          'x-webhook-id': 'evt_nots',
        },
        rawBody: Buffer.from(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /Missing required header: x-webhook-timestamp/,
      );
    });

    it('rejects malformed timestamp headers (non-numeric, float, negative)', async () => {
      for (const badTs of ['not-a-number', '1750000000.5', '-100', '0']) {
        const request = {
          headers: signedHeaders(RAW_BODY, {
            timestamp: badTs,
            eventId: `evt_badts_${badTs}`,
          }),
          rawBody: Buffer.from(RAW_BODY),
        };
        await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
          UnauthorizedException,
        );
      }
    });

    it('rejects malformed events with no event ID header and non-JSON body', async () => {
      const raw = 'not-json-payload';
      const request = {
        headers: signedHeaders(raw, { eventId: null }),
        rawBody: Buffer.from(raw),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /Missing required webhook event identifier/i,
      );
    });

    it('rejects when body was already parsed into an object without rawBody', async () => {
      const request = {
        headers: signedHeaders(RAW_BODY, { eventId: 'evt_parsed' }),
        body: JSON.parse(RAW_BODY),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        /rawBody: true/,
      );
    });

    it('rejects an empty Buffer body', async () => {
      const request = {
        headers: signedHeaders('', { eventId: 'evt_empty' }),
        rawBody: Buffer.alloc(0),
      };

      await expect(guard.canActivate(contextFor(request))).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });
});
