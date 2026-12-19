# Webhook Signature Freshness & Replay Protection

Agri-Fi enforces cryptographic authenticity, timestamp freshness, bounded clock skew, and event-ID replay protection on all incoming webhooks guarded by `WebhookSignatureGuard`.

## Required Headers

| Header | Required | Description |
| :--- | :--- | :--- |
| `x-webhook-timestamp` | Yes | Positive integer Unix epoch timestamp in seconds when the webhook was signed. |
| `x-webhook-signature` | Yes | Lowercase 64-character hex HMAC-SHA256 signature computed over timestamp and body digest. |
| `x-webhook-id` | Recommended | Unique event identifier used for replay deduplication. Falls back to `x-webhook-delivery` or JSON body `id` / `eventId`. |

## Canonical Signature Algorithm

To bind both the request timestamp and the exact raw body bytes:

1. Compute the SHA-256 hex digest of the raw HTTP request body:
   ```text
   bodyDigest = SHA256(rawBody).hex()
   ```
2. Construct the signed message:
   ```text
   signedPayload = "${timestamp}.${bodyDigest}"
   ```
3. Compute the HMAC-SHA256 digest with `WEBHOOK_SECRET`:
   ```text
   signature = HMAC_SHA256(WEBHOOK_SECRET, signedPayload).hex()
   ```
4. Verify with a constant-time comparison (`crypto.timingSafeEqual`).

## Freshness Window & Clock Skew Limits

| Environment Variable | Default | Purpose |
| :--- | :--- | :--- |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` (5 minutes) | Maximum past age (`now - timestamp <= 300s`). Older requests are rejected with `401 Unauthorized`. |
| `WEBHOOK_MAX_FUTURE_SKEW_SECONDS` | `60` (1 minute) | Maximum future clock drift tolerated from sender clocks (`timestamp - now <= 60s`). Requests further in the future are rejected with `401 Unauthorized`. |
| `WEBHOOK_REPLAY_TTL_SECONDS` | `600` (10 minutes) | Minimum retention window for seen event IDs. Always enforced to be at least `WEBHOOK_TOLERANCE_SECONDS + WEBHOOK_MAX_FUTURE_SKEW_SECONDS` so no expired replay entry can still fall inside the freshness window. |

### Operational Guidance on Clock Skew

- Ensure webhook senders synchronize clocks via NTP (typical drift < 1s).
- Do not increase `WEBHOOK_MAX_FUTURE_SKEW_SECONDS` beyond `120` seconds in production, as a larger future window widens the replay surface.
- Event IDs are recorded in the replay store **only after** timestamp validation and HMAC verification succeed, preventing unauthenticated callers from poisoning the deduplication cache.
