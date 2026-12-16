import { parseHorizonResult } from './horizon-result';

describe('parseHorizonResult', () => {
  it('classifies a successful Horizon transaction', () => {
    expect(parseHorizonResult({ successful: true })).toMatchObject({
      classification: 'success',
      successful: true,
    });
  });

  it('classifies fee and sequence errors as retryable', () => {
    expect(
      parseHorizonResult({
        response: {
          status: 400,
          data: {
            extras: { result_codes: { transaction: 'tx_insufficient_fee' } },
          },
        },
      }).classification,
    ).toBe('retryable');

    expect(
      parseHorizonResult({
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_bad_seq' } } },
        },
      }).classification,
    ).toBe('retryable');
  });

  it('uses operation result codes for failed submissions', () => {
    expect(
      parseHorizonResult({
        response: {
          status: 400,
          data: {
            extras: {
              result_codes: {
                transaction: 'tx_failed',
                operations: ['op_no_trust'],
              },
            },
          },
        },
      }),
    ).toMatchObject({
      classification: 'retryable',
      transactionCode: 'tx_failed',
      operationCodes: ['op_no_trust'],
    });
  });

  it('classifies known terminal submission failures', () => {
    expect(
      parseHorizonResult({
        response: {
          status: 400,
          data: {
            extras: {
              result_codes: {
                transaction: 'tx_bad_auth',
                operations: [],
              },
            },
          },
        },
      }).classification,
    ).toBe('terminal');
  });

  it('classifies transient HTTP failures as retryable', () => {
    expect(parseHorizonResult({ response: { status: 503 } })).toMatchObject({
      classification: 'retryable',
      httpStatus: 503,
    });
  });

  it('keeps transaction lookups that are not found in the unknown class', () => {
    expect(parseHorizonResult({ response: { status: 404 } })).toMatchObject({
      classification: 'unknown',
      httpStatus: 404,
    });
  });

  it('keeps unknown and malformed provider results unknown without exposing raw data', () => {
    const rawSecret = 'provider-secret-must-not-be-retained';
    const result = parseHorizonResult({
      response: {
        status: 400,
        data: {
          secret: rawSecret,
          extras: {
            result_codes: {
              transaction: 'tx_future_provider_code',
              operations: ['not-a-code', rawSecret],
            },
          },
        },
      },
    });

    expect(result).toEqual({
      classification: 'unknown',
      transactionCode: 'tx_future_provider_code',
      operationCodes: [],
      httpStatus: 400,
      successful: null,
    });
    expect(JSON.stringify(result)).not.toContain(rawSecret);
  });

  it('does not classify malformed result-code containers from HTTP status alone', () => {
    expect(
      parseHorizonResult({
        response: {
          status: 400,
          data: { extras: { result_codes: 'unrecognized payload' } },
        },
      }).classification,
    ).toBe('unknown');
  });
});
