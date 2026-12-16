export type HorizonResultClassification =
  'success' | 'retryable' | 'terminal' | 'unknown';

export interface NormalizedHorizonResult {
  classification: HorizonResultClassification;
  transactionCode: string | null;
  operationCodes: string[];
  httpStatus: number | null;
  successful: boolean | null;
}

const RETRYABLE_TRANSACTION_CODES = new Set([
  'tx_bad_seq',
  'tx_insufficient_balance',
  'tx_insufficient_fee',
  'tx_internal_error',
  'tx_too_early',
  'tx_too_late',
]);

const TERMINAL_TRANSACTION_CODES = new Set([
  'tx_bad_auth',
  'tx_bad_auth_extra',
  'tx_bad_ledger',
  'tx_bad_sponsorship',
  'tx_bad_min_seq_age_or_gap',
  'tx_fee_bump_inner_failed',
  'tx_missing_operation',
  'tx_no_account',
  'tx_not_supported',
]);

const RETRYABLE_OPERATION_CODES = new Set([
  'op_buy_no_trust',
  'op_line_full',
  'op_low_reserve',
  'op_no_trust',
  'op_sell_no_trust',
  'op_src_no_trust',
  'op_underfunded',
]);

const TERMINAL_OPERATION_CODES = new Set([
  'op_already_exists',
  'op_bad_auth',
  'op_bad_auth_extra',
  'op_malformed',
  'op_no_account',
  'op_no_destination',
  'op_no_issuer',
  'op_no_source_account',
  'op_not_authorized',
  'op_not_supported',
  'op_src_not_authorized',
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function normalizeCode(value: unknown, prefix: 'tx' | 'op'): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !new RegExp(`^${prefix}_[a-z0-9_]+$`).test(value)
  ) {
    return null;
  }
  return value;
}

function classifyCodes(
  transactionCode: string | null,
  operationCodes: string[],
): HorizonResultClassification {
  const codes = [
    ...(transactionCode ? [transactionCode] : []),
    ...operationCodes,
  ].filter((code) => code !== 'tx_failed');

  if (codes.length === 0) return 'unknown';

  if (
    codes.some(
      (code) =>
        TERMINAL_TRANSACTION_CODES.has(code) ||
        TERMINAL_OPERATION_CODES.has(code),
    )
  ) {
    return 'terminal';
  }

  const knownCodes = codes.filter(
    (code) =>
      RETRYABLE_TRANSACTION_CODES.has(code) ||
      RETRYABLE_OPERATION_CODES.has(code),
  );
  if (knownCodes.length === codes.length) return 'retryable';

  return 'unknown';
}

/**
 * Normalize Horizon transaction responses and submission errors without
 * retaining provider messages or raw payloads, which can contain sensitive data.
 */
export function parseHorizonResult(input: unknown): NormalizedHorizonResult {
  const root =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const response =
    root.response && typeof root.response === 'object'
      ? (root.response as Record<string, unknown>)
      : {};
  const responseData =
    response.data && typeof response.data === 'object'
      ? (response.data as Record<string, unknown>)
      : {};
  const data =
    root.data && typeof root.data === 'object'
      ? (root.data as Record<string, unknown>)
      : responseData;
  const extras =
    data.extras && typeof data.extras === 'object'
      ? (data.extras as Record<string, unknown>)
      : {};
  const hasResultCodes = Object.prototype.hasOwnProperty.call(
    extras,
    'result_codes',
  );
  const resultCodes =
    extras.result_codes && typeof extras.result_codes === 'object'
      ? (extras.result_codes as Record<string, unknown>)
      : {};

  const transactionCode = normalizeCode(resultCodes.transaction, 'tx');
  const operationCodes = Array.isArray(resultCodes.operations)
    ? resultCodes.operations
        .map((code) => normalizeCode(code, 'op'))
        .filter((code): code is string => code !== null)
    : [];
  const httpStatus =
    typeof response.status === 'number' &&
    Number.isInteger(response.status) &&
    response.status >= 100 &&
    response.status <= 599
      ? response.status
      : null;
  const successful =
    typeof root.successful === 'boolean' ? root.successful : null;

  let classification: HorizonResultClassification;
  if (successful === true || transactionCode === 'tx_success') {
    classification = 'success';
  } else {
    classification = classifyCodes(transactionCode, operationCodes);

    if (
      classification === 'unknown' &&
      !hasResultCodes &&
      httpStatus !== null
    ) {
      if (RETRYABLE_HTTP_STATUSES.has(httpStatus)) {
        classification = 'retryable';
      } else if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 404) {
        classification = 'terminal';
      }
    }
  }

  return {
    classification,
    transactionCode,
    operationCodes,
    httpStatus,
    successful,
  };
}
