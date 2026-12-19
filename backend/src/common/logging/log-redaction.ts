/**
 * Central structured log & error metadata redaction utility (#1491).
 *
 * Ensures passwords, auth/session tokens, Stellar/payment secrets, and KYC/PII
 * data never enter structured application logs or error stack traces.
 *
 * Canonical redaction rules are documented in `docs/security/log-redaction.md`.
 */

export const REDACTED_PLACEHOLDER = '[REDACTED]';

/**
 * Pino fast-path redaction paths applied to structured HTTP & application logs.
 */
export const PINO_REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-api-key"]',
  'req.headers["x-webhook-signature"]',
  'req.headers["x-auth-token"]',
  'res.headers["set-cookie"]',
  'password',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.confirmPassword',
  '*.passphrase',
  'secret',
  '*.secret',
  '*.secretKey',
  '*.privateKey',
  '*.issuerSecretKey',
  '*.escrowSecretKey',
  '*.encryptedEscrowSecret',
  '*.signingKey',
  '*.webhookSecret',
  '*.paymentSecret',
  '*.clientSecret',
  '*.mnemonic',
  '*.seedPhrase',
  '*.cvv',
  '*.cvc',
  '*.cardNumber',
  '*.pan',
  '*.iban',
  '*.routingNumber',
  '*.bankAccountNumber',
  '*.ssn',
  '*.taxId',
  '*.tin',
  '*.passportNumber',
  '*.nationalId',
  '*.driversLicense',
  '*.dateOfBirth',
  '*.dob',
  '*.kycData',
  '*.kycDocument',
  '*.biometricData',
];

/**
 * Field names whose values are completely replaced with `[REDACTED]`.
 */
const FULL_REDACT_KEY_PATTERNS: RegExp[] = [
  /pass(word|phrase|code)?/i,
  /secret/i,
  /private[_-]?key/i,
  /signing[_-]?key/i,
  /encryption[_-]?key/i,
  /mnemonic|seed[_-]?phrase/i,
  /^(cvv|cvc|card[_-]?number|pan|pin|iban|swift|bic|routing[_-]?number|bank[_-]?account|account[_-]?number)$/i,
  /^(ssn|social[_-]?security|tax[_-]?id|tin|date[_-]?of[_-]?birth|dob|biometric|kyc[_-]?data|kyc[_-]?payload|kyc[_-]?raw)$/i,
  /^(authorization|cookie|set-cookie|x-webhook-signature)$/i,
];

/**
 * Field names whose values represent tokens / API keys and should use masked
 * representations (preserving short non-secret prefix/suffix for correlation).
 */
const TOKEN_MASK_KEY_PATTERNS: RegExp[] = [
  /token/i,
  /api[_-]?key/i,
  /^jwt$/i,
  /^bearer$/i,
  /^session[_-]?id$/i,
  /^x-api-key$/i,
];

/**
 * Field names whose values represent KYC / identity / government document
 * identifiers and should use masked representations (`***1234`).
 */
const DOCUMENT_ID_MASK_KEY_PATTERNS: RegExp[] = [
  /document[_-]?(id|number|no|ref)/i,
  /passport[_-]?(id|number|no)?/i,
  /national[_-]?id/i,
  /drivers?[_-]?licen[cs]e/i,
  /id[_-]?card[_-]?(number|no)?/i,
  /kyc[_-]?doc(ument)?[_-]?id/i,
  /government[_-]?id/i,
];

/**
 * Query parameter names redacted when sanitizing request URLs.
 */
const SENSITIVE_QUERY_PARAMS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'jwt',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'pass',
  'code',
  'signature',
  'sig',
  'auth',
  'session',
  'ssn',
  'tax_id',
  'document_number',
]);

/**
 * Masks a token or API key so operators can correlate prefixes/suffixes
 * without exposing usable credentials.
 */
export function maskToken(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) {
    return REDACTED_PLACEHOLDER;
  }

  // Strip optional "Bearer " prefix before masking
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (bearerMatch) {
    return `Bearer ${maskToken(bearerMatch[1])}`;
  }

  const prefixLen = Math.min(4, Math.floor(trimmed.length / 4));
  const suffixLen = Math.min(4, Math.floor(trimmed.length / 4));
  return `${trimmed.slice(0, prefixLen)}***${trimmed.slice(-suffixLen)}`;
}

/**
 * Masks a KYC/government document identifier, preserving only the last 4
 * characters (or returning `[REDACTED]` for short values).
 */
export function maskDocumentId(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) {
    return REDACTED_PLACEHOLDER;
  }
  return `***${trimmed.slice(-4)}`;
}

/**
 * Redacts sensitive query string parameters from a URL or path.
 */
export function sanitizeUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.includes('?')) {
    return rawUrl;
  }

  const queryIndex = rawUrl.indexOf('?');
  const base = rawUrl.slice(0, queryIndex);
  const query = rawUrl.slice(queryIndex + 1);

  const sanitizedParts = query.split('&').map((pair) => {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) return pair;
    const key = pair.slice(0, eqIdx);
    let decodedKey = key;
    try {
      decodedKey = decodeURIComponent(key);
    } catch {
      decodedKey = key;
    }
    if (
      SENSITIVE_QUERY_PARAMS.has(decodedKey.toLowerCase()) ||
      FULL_REDACT_KEY_PATTERNS.some((p) => p.test(decodedKey)) ||
      TOKEN_MASK_KEY_PATTERNS.some((p) => p.test(decodedKey))
    ) {
      return `${key}=${REDACTED_PLACEHOLDER}`;
    }
    return pair;
  });

  return `${base}?${sanitizedParts.join('&')}`;
}

/**
 * Scrubs inline sensitive literals from free-form log messages and stack traces:
 * - Bearer tokens & JWTs
 * - Stellar secret seeds (`S[A-Z2-7]{55}`)
 * - Credentialed connection URLs (`postgres://user:pass@host`)
 * - Key=value / JSON-style secret assignments (`password=...`, `secret=...`, `api_key=...`)
 * - US SSN patterns (`123-45-6789`)
 * - Payment card numbers (13–19 digits with optional spaces/dashes)
 */
export function redactString(input: string): string {
  if (!input) return input;

  let out = input;

  // 1. Bearer tokens
  out = out.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, (match) => {
    const token = match.replace(/^Bearer\s+/i, '');
    return `Bearer ${maskToken(token)}`;
  });

  // 2. Standalone JWTs (three base64url segments starting with eyJ)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    (jwt) => maskToken(jwt),
  );

  // 3. Stellar secret keys (StrKey ed25519 seed: S + 55 base32 chars)
  out = out.replace(/\bS[A-Z2-7]{55}\b/g, REDACTED_PLACEHOLDER);

  // 4. Connection URLs with embedded credentials (e.g. postgres://user:pass@host)
  out = out.replace(
    /\b([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+):([^@\s/]+)@/gi,
    `$1:${REDACTED_PLACEHOLDER}@`,
  );

  // 5. Key=value or "key":"value" secret patterns in messages & stack traces
  out = out.replace(
    /((?:password|passphrase|secret|private[_-]?key|payment[_-]?secret|webhook[_-]?secret|client[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|ssn|tax[_-]?id|passport[_-]?number|cvv)\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi,
    (_full, prefix: string, val: string) => {
      if (val === REDACTED_PLACEHOLDER) return `${prefix}${val}`;
      if (/token|api[_-]?key/i.test(prefix)) {
        return `${prefix}${maskToken(val)}`;
      }
      if (/passport/i.test(prefix)) {
        return `${prefix}${maskDocumentId(val)}`;
      }
      return `${prefix}${REDACTED_PLACEHOLDER}`;
    },
  );

  // 6. SSN patterns (XXX-XX-XXXX)
  out = out.replace(/\b\d{3}-\d{2}-\d{4}\b/g, REDACTED_PLACEHOLDER);

  // 7. Payment card numbers (13-19 digits, optionally grouped by spaces/dashes)
  out = out.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, '');
    // Avoid redacting 13-digit Unix epoch timestamps in ms (e.g. 1700000000000)
    if (digits.length === 13 && /^1[5-9]\d{11}$/.test(digits)) {
      return match;
    }
    return REDACTED_PLACEHOLDER;
  });

  return out;
}

function classifyKey(
  key: string,
): 'full' | 'token' | 'document' | 'url' | 'none' {
  if (/^url$/i.test(key) || /originalUrl/i.test(key)) {
    return 'url';
  }
  if (DOCUMENT_ID_MASK_KEY_PATTERNS.some((p) => p.test(key))) {
    return 'document';
  }
  if (TOKEN_MASK_KEY_PATTERNS.some((p) => p.test(key))) {
    return 'token';
  }
  if (FULL_REDACT_KEY_PATTERNS.some((p) => p.test(key))) {
    return 'full';
  }
  return 'none';
}

/**
 * Recursively redacts sensitive fields and inline secrets from any structured
 * log payload, array, or Error object. Safe against circular references.
 */
export function redactValue(
  value: unknown,
  maxDepth = 8,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactString(value);
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Buffer.isBuffer(value)) {
    return REDACTED_PLACEHOLDER;
  }

  if (value instanceof Error) {
    return redactError(value, maxDepth, seen);
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (maxDepth <= 0) {
    return '[MaxDepth]';
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, maxDepth - 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const kind = classifyKey(key);
    if (kind === 'full') {
      out[key] = REDACTED_PLACEHOLDER;
      continue;
    }
    if (kind === 'token') {
      out[key] =
        typeof val === 'string' ? maskToken(val) : REDACTED_PLACEHOLDER;
      continue;
    }
    if (kind === 'document') {
      out[key] =
        typeof val === 'string' ? maskDocumentId(val) : REDACTED_PLACEHOLDER;
      continue;
    }
    if (kind === 'url' && typeof val === 'string') {
      out[key] = redactString(sanitizeUrl(val));
      continue;
    }
    out[key] = redactValue(val, maxDepth - 1, seen);
  }

  return out;
}

/**
 * Redacts Error objects, including message, stack trace, cause chain, and any
 * custom attached metadata properties (e.g. Axios config/headers, DB params).
 */
export function redactError(
  err: unknown,
  maxDepth = 6,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  if (!(err instanceof Error)) {
    return {
      message:
        typeof err === 'string'
          ? redactString(err)
          : String(redactValue(err, maxDepth, seen)),
    };
  }

  if (seen.has(err)) {
    return { name: err.name, message: '[Circular]' };
  }
  seen.add(err);

  const result: Record<string, unknown> = {
    name: err.name,
    message: redactString(err.message ?? ''),
  };

  if (err.stack) {
    result.stack = redactString(err.stack);
  }

  const errRecord = err as unknown as Record<string, unknown>;
  for (const key of Object.keys(errRecord)) {
    if (
      key === 'name' ||
      key === 'message' ||
      key === 'stack' ||
      key === 'cause'
    ) {
      continue;
    }
    const kind = classifyKey(key);
    const val = errRecord[key];
    if (kind === 'full') {
      result[key] = REDACTED_PLACEHOLDER;
    } else if (kind === 'token') {
      result[key] =
        typeof val === 'string' ? maskToken(val) : REDACTED_PLACEHOLDER;
    } else if (kind === 'document') {
      result[key] =
        typeof val === 'string' ? maskDocumentId(val) : REDACTED_PLACEHOLDER;
    } else {
      result[key] = redactValue(val, maxDepth - 1, seen);
    }
  }

  if ('cause' in err && (err as { cause?: unknown }).cause !== undefined) {
    result.cause = redactValue(
      (err as { cause?: unknown }).cause,
      maxDepth - 1,
      seen,
    );
  }

  return result;
}
