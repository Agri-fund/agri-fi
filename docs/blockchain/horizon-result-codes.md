# Horizon transaction result handling

Backend Stellar flows use `parseHorizonResult` in
`backend/src/stellar/horizon-result.ts` to normalize Horizon responses and
submission errors. The normalized result includes transaction/operation result
codes, HTTP status, and a classification; provider messages and raw payloads
must not be copied into logs, audit records, or API responses.

| Classification | Meaning | Handling guidance |
| --- | --- | --- |
| `success` | Horizon confirms a successful transaction. | Persist success and continue the successful state transition. |
| `retryable` | A known sequence, fee, transient transport, or recoverable operation condition was reported. | Retry only through the caller's bounded, condition-specific policy (for example refreshing sequence, fee bumping, or restoring a trustline). |
| `terminal` | A known authorization, malformed request, unsupported operation, or other non-recoverable result was reported. | Stop automatic retries and persist the normalized result code. |
| `unknown` | Horizon supplied no result code, a new result code, or conflicting/unrecognized data. | Do not assume success or retry indefinitely. Preserve the existing bounded fallback and alert/review behavior. |

`tx_failed` is a Horizon wrapper indicating an operation failed; classify the
operation result codes when present. A transaction lookup returning HTTP 404 is
not by itself a terminal transaction result because it may not have reached
Horizon yet.
