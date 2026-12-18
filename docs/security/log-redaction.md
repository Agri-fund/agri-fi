# Structured Application Log Redaction Policy & Incident Verification

> **Source of truth**: `backend/src/common/logging/log-redaction.ts`
> **Wired into**: `loggingConfig` (`nestjs-pino`), `CustomLogger`, and `HttpExceptionFilter`

## 1. Objective

Application logs and error metadata across **development**, **staging**, and **production** must never expose:

- Passwords, passphrases, or credentialed connection strings
- Authentication/session tokens, JWTs, API keys, or webhook signatures
- Payment secrets, bank account/routing numbers, IBANs, PANs, or CVVs
- Stellar secret keys (`S[A-Z2-7]{55}`), mnemonics, or KMS/encryption keys
- KYC & PII attributes (SSNs, tax IDs/TINs, passport/national ID numbers, dates of birth, raw KYC payloads)

## 2. Redaction & Masking Rules

| Category | Example Fields / Patterns | Representation in Logs |
| :--- | :--- | :--- |
| **Passwords & Secrets** | `password`, `passphrase`, `secret`, `privateKey`, `issuerSecretKey`, `escrowSecretKey`, `webhookSecret`, `paymentSecret`, `clientSecret`, `mnemonic`, `seedPhrase` | `[REDACTED]` |
| **HTTP Auth Headers** | `authorization`, `cookie`, `set-cookie`, `x-webhook-signature` | `[REDACTED]` |
| **Tokens & API Keys** | `accessToken`, `refreshToken`, `jwt`, `apiKey`, `x-api-key`, `sessionId`, `Bearer <token>` | Masked prefix/suffix (`eyJh***xyz9`), or `[REDACTED]` if length `<= 8` |
| **KYC / Document Identifiers** | `documentId`, `documentNumber`, `passportNumber`, `nationalId`, `driversLicense`, `kycDocumentId`, `governmentId` | Last 4 characters only (`***6789`), or `[REDACTED]` if length `<= 4` |
| **Payment & Banking Data** | `cardNumber`, `pan`, `cvv`, `iban`, `routingNumber`, `bankAccountNumber`, 13–19 digit card literals | `[REDACTED]` |
| **KYC / PII Attributes** | `ssn`, `taxId`, `tin`, `dateOfBirth`, `dob`, `kycData`, `kycDocument`, `biometricData`, `XXX-XX-XXXX` literals | `[REDACTED]` |
| **Stellar Secret Seeds** | Inline `S[A-Z2-7]{55}` in any string or stack trace | `[REDACTED]` |
| **URL Query Parameters** | `?token=...`, `?api_key=...`, `?secret=...`, `?password=...`, `?signature=...`, `?code=...` | `?token=[REDACTED]` |
| **Error Metadata & Stack Traces** | `Error.message`, `Error.stack`, `Error.cause`, attached request/config metadata | Recursively scrubbed via `redactError()` |

## 3. Enforcement Architecture

1. **Pino Fast-Path Redaction (`logging.config.ts`)**: `PINO_REDACT_PATHS` redacts top-level and nested HTTP headers and known sensitive fields before serialization.
2. **Pino `hooks.logMethod` & `serializers.err`**: Recursively applies `redactValue()`, `redactString()`, and `redactError()` to every structured log argument, free-form message, and Error stack trace.
3. **Request URL Sanitizer**: `serializers.req` strips sensitive query parameters via `sanitizeUrl(req.url)`.
4. **Fallback Logger & Exception Filter**: `CustomLogger` and `HttpExceptionFilter` route messages and server error stack traces through `redactValue()` / `redactError()`.

## 4. Incident Verification Procedures (All Environments)

Run these verification checks during security reviews, post-deploy smoke checks, and incident response across **development**, **staging**, and **production**.

### 4.1 Automated Security Regression Test

```bash
cd backend
npx jest src/common/logging/log-redaction.spec.ts
```

### 4.2 Live Log Stream Verification (Development / Staging / Production)

Scan recent structured JSON logs from each environment's log sink (stdout, Fluentd/OpenSearch, or Kubernetes pod logs) for any leakage indicators:

```bash
# 1. Check for raw Stellar secret seeds (S + 55 base32 chars)
grep -E '\bS[A-Z2-7]{55}\b' app.log

# 2. Check for unmasked JWTs (3 base64url segments without ***)
grep -E '\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b' app.log

# 3. Check for unredacted SSNs (XXX-XX-XXXX)
grep -E '\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b' app.log

# 4. Check for unredacted credentialed DB/broker URLs
grep -E '(postgres|postgresql|amqp|redis)://[^:/@]+:[^@\[REDACTED\]]+@' app.log

# 5. Check structured JSON fields for non-redacted password/secret values
jq -r 'select(.password != null and .password != "[REDACTED]") | .' app.log
```

**Expected result in every environment**: zero matches for all 5 checks.

### 4.3 Incident Containment & Remediation Checklist

If any sensitive field is ever detected in logs:

1. **Rotate** the exposed credential/token/secret immediately (Stellar key rotation, JWT signing key rotation, payment/webhook secret rotation).
2. **Purge** affected log indices/retention buckets in the log aggregator (Fluentd/OpenSearch/CloudWatch/Sentry) for the exposure window across all affected environments.
3. **Add** the offending field name or pattern to `backend/src/common/logging/log-redaction.ts` and add a failing-then-passing regression case to `backend/src/common/logging/log-redaction.spec.ts`.
4. **Re-verify** all environments using Section 4.2 after deploying the patch.
