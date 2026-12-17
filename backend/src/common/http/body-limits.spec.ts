import { BadRequestException } from '@nestjs/common';
import {
  captureRawBodyAndEnforceWebhookLimit,
  DEFAULT_JSON_BODY_LIMIT_BYTES,
  DEFAULT_MULTIPART_FILE_LIMIT_BYTES,
  DEFAULT_WEBHOOK_BODY_LIMIT_BYTES,
  getHttpBodyLimits,
  isPayloadTooLargeError,
  isWebhookRequestPath,
} from './body-limits';

describe('HTTP request body limits', () => {
  it('uses the documented defaults and accepts validated overrides', () => {
    expect(getHttpBodyLimits({} as NodeJS.ProcessEnv)).toEqual({
      jsonBytes: DEFAULT_JSON_BODY_LIMIT_BYTES,
      webhookBytes: DEFAULT_WEBHOOK_BODY_LIMIT_BYTES,
      multipartFileBytes: DEFAULT_MULTIPART_FILE_LIMIT_BYTES,
    });
    expect(
      getHttpBodyLimits({
        HTTP_JSON_BODY_LIMIT_BYTES: '2048',
        HTTP_WEBHOOK_BODY_LIMIT_BYTES: '1024',
        HTTP_MULTIPART_FILE_LIMIT_BYTES: '4096',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      jsonBytes: 2048,
      webhookBytes: 1024,
      multipartFileBytes: 4096,
    });
  });

  it.each([
    ['/v1/auth/kyc/webhook', true],
    ['/v1/insurance/providers/id/webhook', true],
    ['/v1/email/inbound', true],
    ['/v1/trade-deals', false],
  ])('recognizes webhook route %s', (path, expected) => {
    expect(isWebhookRequestPath(path)).toBe(expected);
  });

  it('accepts webhook bodies at the boundary and rejects the first byte over', () => {
    const verify = captureRawBodyAndEnforceWebhookLimit({
      jsonBytes: 2048,
      webhookBytes: 4,
      multipartFileBytes: 4096,
    });
    const request = { path: '/v1/auth/webhook' } as any;

    expect(() => verify(request, {} as any, Buffer.from('1234'))).not.toThrow();
    expect(request.rawBody).toEqual(Buffer.from('1234'));
    expect(() => verify(request, {} as any, Buffer.from('12345'))).toThrow(
      expect.objectContaining({ status: 413, type: 'entity.too.large' }),
    );
  });

  it.each([
    [{ status: 413 }, true],
    [{ type: 'entity.too.large' }, true],
    [{ code: 'LIMIT_FILE_SIZE' }, true],
    [{ code: 'LIMIT_UNEXPECTED_FILE' }, false],
  ])('classifies size errors %#', (error, expected) => {
    expect(isPayloadTooLargeError(error)).toBe(expected);
  });

  it('recognizes Multer field and part limit exceptions after Nest transforms them', () => {
    expect(
      isPayloadTooLargeError(new BadRequestException('Field value too long')),
    ).toBe(true);
    expect(
      isPayloadTooLargeError(new BadRequestException('Unexpected field')),
    ).toBe(false);
  });
});
