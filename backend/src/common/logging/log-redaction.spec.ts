import { Writable } from 'stream';
import pino from 'pino';
import {
  REDACTED_PLACEHOLDER,
  maskDocumentId,
  maskToken,
  redactError,
  redactString,
  redactValue,
  sanitizeUrl,
} from './log-redaction';
import { loggingConfig } from './logging.config';
import { CustomLogger } from '../logger/custom-logger.service';

describe('Structured Log Redaction Security Suite (#1491)', () => {
  const SAMPLE_STELLAR_SECRET =
    'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const SAMPLE_JWT =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyIsInJvbGUiOiJhZG1pbiJ9.signatureSecretValue12345';
  const SAMPLE_PASSWORD = 'SuperSecretPassword!2026';
  const SAMPLE_PAYMENT_SECRET = 'whsec_live_9876543210abcdef';
  const SAMPLE_SSN = '123-45-6789';
  const SAMPLE_PASSPORT = 'P987654321';
  const SAMPLE_DOCUMENT_ID = 'DOC-2026-99887766';
  const SAMPLE_API_KEY = 'agfi_live_9f8e7d6c5b4a3210';

  describe('token and document identifier masking', () => {
    it('masks tokens while preserving non-secret prefix/suffix', () => {
      const masked = maskToken(SAMPLE_JWT);
      expect(masked).toContain('***');
      expect(masked).not.toContain(
        'eyJzdWIiOiJ1c2VyLTEyMyIsInJvbGUiOiJhZG1pbiJ9',
      );
      expect(masked).toBe('eyJh***2345');

      expect(maskToken(`Bearer ${SAMPLE_API_KEY}`)).toBe('Bearer agfi***3210');
      expect(maskToken('short')).toBe(REDACTED_PLACEHOLDER);
    });

    it('masks document identifiers to last 4 characters only', () => {
      expect(maskDocumentId(SAMPLE_PASSPORT)).toBe('***4321');
      expect(maskDocumentId(SAMPLE_DOCUMENT_ID)).toBe('***7766');
      expect(maskDocumentId('1234')).toBe(REDACTED_PLACEHOLDER);
    });

    it('redacts sensitive query parameters from URLs', () => {
      const url = `/v1/auth/verify?token=${SAMPLE_JWT}&redirect=/dashboard&api_key=${SAMPLE_API_KEY}`;
      const sanitized = sanitizeUrl(url);
      expect(sanitized).toBe(
        `/v1/auth/verify?token=${REDACTED_PLACEHOLDER}&redirect=/dashboard&api_key=${REDACTED_PLACEHOLDER}`,
      );
      expect(sanitized).not.toContain(SAMPLE_JWT);
      expect(sanitized).not.toContain(SAMPLE_API_KEY);
    });
  });

  describe('representative payloads (auth, payment, Stellar, KYC)', () => {
    it('redacts all sensitive fields recursively without mutating non-sensitive telemetry', () => {
      const payload = {
        traceId: 'trace-001',
        userId: 'user-42',
        auth: {
          password: SAMPLE_PASSWORD,
          accessToken: SAMPLE_JWT,
          refreshToken: 'rt_99887766554433221100',
          apiKey: SAMPLE_API_KEY,
        },
        payment: {
          paymentSecret: SAMPLE_PAYMENT_SECRET,
          webhookSecret: 'whsec_test_11223344',
          cardNumber: '4532-1111-2222-3333',
          cvv: '842',
          iban: 'GB29NWBK60161331926819',
          amountUsd: 2500,
        },
        stellar: {
          publicKey: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          issuerSecretKey: SAMPLE_STELLAR_SECRET,
          mnemonic:
            'witch collapse practice feed shame open despair creek road again ice least',
        },
        kyc: {
          ssn: SAMPLE_SSN,
          taxId: '98-7654321',
          passportNumber: SAMPLE_PASSPORT,
          documentId: SAMPLE_DOCUMENT_ID,
          dateOfBirth: '1990-05-14',
          kycData: { rawImageBase64: 'sensitive-image-bytes' },
          status: 'VERIFIED',
        },
      };

      const redacted = redactValue(payload) as Record<string, any>;
      const serialized = JSON.stringify(redacted);

      // Zero raw sensitive secrets in serialized output
      for (const secret of [
        SAMPLE_PASSWORD,
        SAMPLE_JWT,
        SAMPLE_PAYMENT_SECRET,
        SAMPLE_STELLAR_SECRET,
        SAMPLE_SSN,
        SAMPLE_PASSPORT,
        SAMPLE_DOCUMENT_ID,
        SAMPLE_API_KEY,
        '4532-1111-2222-3333',
        'GB29NWBK60161331926819',
        '1990-05-14',
        'sensitive-image-bytes',
        'witch collapse practice',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      // Verify exact redaction vs masked representations
      expect(redacted.auth.password).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.auth.accessToken).toBe('eyJh***2345');
      expect(redacted.auth.apiKey).toBe('agfi***3210');
      expect(redacted.payment.paymentSecret).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.payment.cvv).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.stellar.issuerSecretKey).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.kyc.ssn).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.kyc.passportNumber).toBe('***4321');
      expect(redacted.kyc.documentId).toBe('***7766');

      // Non-sensitive fields remain intact for debugging & observability
      expect(redacted.traceId).toBe('trace-001');
      expect(redacted.userId).toBe('user-42');
      expect(redacted.payment.amountUsd).toBe(2500);
      expect(redacted.kyc.status).toBe('VERIFIED');
    });

    it('handles circular references safely without throwing', () => {
      const obj: Record<string, unknown> = { password: SAMPLE_PASSWORD };
      obj.self = obj;
      const redacted = redactValue(obj) as Record<string, unknown>;
      expect(redacted.password).toBe(REDACTED_PLACEHOLDER);
      expect(redacted.self).toBe('[Circular]');
    });
  });

  describe('error metadata and stack trace scrubbing', () => {
    it('scrubs secrets embedded in Error messages, stack traces, causes, and metadata', () => {
      const cause = new Error(
        `Connection failed for postgres://agri:DbPass123!@db.internal:5432/agri_fi with key ${SAMPLE_STELLAR_SECRET}`,
      );
      const err: any = new Error(
        `Provider rejected Bearer ${SAMPLE_JWT} for ssn=${SAMPLE_SSN} password=${SAMPLE_PASSWORD}`,
      );
      err.cause = cause;
      err.stack = `Error: Provider rejected Bearer ${SAMPLE_JWT}\n    at PaymentClient.charge (/app/src/pay.ts:42:11)\n    secret=${SAMPLE_PAYMENT_SECRET}`;
      err.config = {
        headers: {
          authorization: `Bearer ${SAMPLE_JWT}`,
          'x-api-key': SAMPLE_API_KEY,
        },
        url: `https://api.provider.test/v1/payouts?api_key=${SAMPLE_API_KEY}`,
      };
      err.documentNumber = SAMPLE_DOCUMENT_ID;

      const redacted = redactError(err);
      const serialized = JSON.stringify(redacted);

      for (const secret of [
        SAMPLE_JWT,
        SAMPLE_STELLAR_SECRET,
        SAMPLE_SSN,
        SAMPLE_PASSWORD,
        SAMPLE_PAYMENT_SECRET,
        SAMPLE_API_KEY,
        SAMPLE_DOCUMENT_ID,
        'DbPass123!',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      expect(redacted.documentNumber).toBe('***7766');
      expect(String(redacted.stack)).toContain('Bearer eyJh***2345');
      expect(String((redacted.cause as any).message)).toContain(
        `postgres://agri:${REDACTED_PLACEHOLDER}@db.internal:5432/agri_fi`,
      );
    });

    it('does not redact 13-digit Unix millisecond timestamps in log strings', () => {
      const msg =
        'Processed settlement at timestamp=1734500000000 successfully';
      expect(redactString(msg)).toBe(msg);
    });
  });

  describe('end-to-end Pino structured log stream integration', () => {
    it('prevents sensitive fields from appearing in raw JSON Pino output', () => {
      const lines: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          lines.push(chunk.toString());
          callback();
        },
      });

      const pinoHttp = loggingConfig.pinoHttp as Record<string, any>;
      const logger = pino(
        {
          level: 'info',
          redact: pinoHttp.redact,
          hooks: pinoHttp.hooks,
          serializers: pinoHttp.serializers,
          formatters: pinoHttp.formatters,
        },
        stream,
      );

      const err = new Error(
        `Horizon auth failed with seed ${SAMPLE_STELLAR_SECRET} and Bearer ${SAMPLE_JWT}`,
      );
      logger.error(
        {
          err,
          password: SAMPLE_PASSWORD,
          paymentSecret: SAMPLE_PAYMENT_SECRET,
          passportNumber: SAMPLE_PASSPORT,
          accessToken: SAMPLE_JWT,
          req: {
            method: 'POST',
            url: `/v1/kyc/submit?token=${SAMPLE_JWT}`,
            headers: {
              authorization: `Bearer ${SAMPLE_JWT}`,
              'user-agent': 'jest-test',
            },
          },
        },
        `Login failed for password=${SAMPLE_PASSWORD} ssn=${SAMPLE_SSN}`,
      );

      expect(lines.length).toBeGreaterThan(0);
      const rawJson = lines.join('\n');

      for (const secret of [
        SAMPLE_STELLAR_SECRET,
        SAMPLE_JWT,
        SAMPLE_PASSWORD,
        SAMPLE_PAYMENT_SECRET,
        SAMPLE_PASSPORT,
        SAMPLE_SSN,
      ]) {
        expect(rawJson).not.toContain(secret);
      }

      const parsed = JSON.parse(lines[0]);
      expect(parsed.password).toBe(REDACTED_PLACEHOLDER);
      expect(parsed.paymentSecret).toBe(REDACTED_PLACEHOLDER);
      expect(parsed.passportNumber).toBe('***4321');
      expect(parsed.accessToken).toBe('eyJh***2345');
      expect(parsed.req.url).toBe(
        `/v1/kyc/submit?token=${REDACTED_PLACEHOLDER}`,
      );
    });
  });

  describe('CustomLogger redaction', () => {
    it('redacts sensitive payloads in production JSON formatting', () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const customLogger = new CustomLogger('SecurityTest');
        const formatted = (customLogger as any).formatMessage(
          'error',
          { password: SAMPLE_PASSWORD, documentId: SAMPLE_DOCUMENT_ID },
          '',
          'ERROR',
          '[SecurityTest]',
          '',
        );
        expect(formatted).not.toContain(SAMPLE_PASSWORD);
        expect(formatted).not.toContain(SAMPLE_DOCUMENT_ID);
        const parsed = JSON.parse(formatted);
        expect(parsed.message.password).toBe(REDACTED_PLACEHOLDER);
        expect(parsed.message.documentId).toBe('***7766');
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });
  });
});
