import {
  CallHandler,
  ExecutionContext,
  mixin,
  NestInterceptor,
  Type,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 1_048_576;
export const DEFAULT_WEBHOOK_BODY_LIMIT_BYTES = 262_144;
export const DEFAULT_MULTIPART_FILE_LIMIT_BYTES = 10_485_760;

export interface HttpBodyLimits {
  jsonBytes: number;
  webhookBytes: number;
  multipartFileBytes: number;
}

export function getHttpBodyLimits(
  env: NodeJS.ProcessEnv = process.env,
): HttpBodyLimits {
  return {
    jsonBytes: Number(
      env.HTTP_JSON_BODY_LIMIT_BYTES ?? DEFAULT_JSON_BODY_LIMIT_BYTES,
    ),
    webhookBytes: Number(
      env.HTTP_WEBHOOK_BODY_LIMIT_BYTES ?? DEFAULT_WEBHOOK_BODY_LIMIT_BYTES,
    ),
    multipartFileBytes: Number(
      env.HTTP_MULTIPART_FILE_LIMIT_BYTES ?? DEFAULT_MULTIPART_FILE_LIMIT_BYTES,
    ),
  };
}

export function isWebhookRequestPath(path: string): boolean {
  return /(?:^|\/)(?:webhook|inbound|callback)(?:\/|$)/i.test(path);
}

export function captureRawBodyAndEnforceWebhookLimit(
  limits: HttpBodyLimits,
): (request: Request, _response: Response, buffer: Buffer) => void {
  return (request, _response, buffer) => {
    if (
      isWebhookRequestPath(request.path) &&
      buffer.length > limits.webhookBytes
    ) {
      const error = new Error(
        'Webhook body exceeds the allowed size.',
      ) as Error & { status: number; type: string };
      error.status = 413;
      error.type = 'entity.too.large';
      throw error;
    }

    (request as Request & { rawBody?: Buffer }).rawBody = buffer;
  };
}

export function limitedFileInterceptor(
  fieldName: string,
  endpointMaxBytes?: number,
): Type<NestInterceptor> {
  class RuntimeLimitedFileInterceptor implements NestInterceptor {
    intercept(context: ExecutionContext, next: CallHandler) {
      const Interceptor = FileInterceptor(fieldName, {
        limits: getMultipartLimits(process.env, endpointMaxBytes),
      });
      return new Interceptor().intercept(context, next);
    }
  }

  return mixin(RuntimeLimitedFileInterceptor);
}

export function getMultipartLimits(
  env: NodeJS.ProcessEnv = process.env,
  endpointMaxBytes?: number,
) {
  const { multipartFileBytes } = getHttpBodyLimits(env);
  return {
    fileSize: Math.min(multipartFileBytes, endpointMaxBytes ?? Infinity) + 1,
    files: 1,
    fields: 20,
    fieldSize: 65_536,
    parts: 21,
  };
}

export function isPayloadTooLargeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    type?: unknown;
    getStatus?: () => unknown;
    getResponse?: () => unknown;
  };
  if (candidate.getStatus?.() === 413) return true;

  const exceptionResponse = candidate.getResponse?.();
  const message =
    typeof exceptionResponse === 'string'
      ? exceptionResponse
      : exceptionResponse &&
          typeof exceptionResponse === 'object' &&
          'message' in exceptionResponse
        ? (exceptionResponse as { message?: unknown }).message
        : undefined;
  if (
    typeof message === 'string' &&
    [
      'Field name too long',
      'Field value too long',
      'Too many fields',
      'Too many files',
      'Too many parts',
    ].includes(message)
  ) {
    return true;
  }

  return (
    candidate.status === 413 ||
    candidate.statusCode === 413 ||
    candidate.type === 'entity.too.large' ||
    candidate.code === 'LIMIT_FILE_SIZE' ||
    candidate.code === 'LIMIT_FIELD_VALUE' ||
    candidate.code === 'LIMIT_PART_COUNT' ||
    candidate.code === 'LIMIT_FILE_COUNT' ||
    candidate.code === 'LIMIT_FIELD_COUNT'
  );
}

export function sendPayloadTooLarge(
  request: Request,
  response: Response,
): void {
  response.status(413).json({
    statusCode: 413,
    error: 'PAYLOAD_TOO_LARGE',
    message: 'Request body exceeds the allowed size.',
    path: request.originalUrl ?? request.url,
    timestamp: new Date().toISOString(),
  });
}

export function bodyParserErrorHandler(
  error: unknown,
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (isPayloadTooLargeError(error)) {
    sendPayloadTooLarge(request, response);
    return;
  }
  next(error);
}
