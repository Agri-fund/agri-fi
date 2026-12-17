import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

/**
 * Serializes response values using the v1 optional-field contract:
 * undefined object properties are omitted, explicit nulls are retained, and
 * empty arrays remain arrays. BigInts are represented as decimal strings.
 */
export function serializeApiResponse(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value as object)) {
    return '[Circular]';
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) =>
      item === undefined ? null : serializeApiResponse(item, seen),
    );
  }

  if (value instanceof Date || value instanceof RegExp) {
    return value;
  }
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return value;
  }

  if (Object.prototype.toString.call(value) !== '[object Object]') {
    return value;
  }

  const result: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(value)) {
    if (property !== undefined) {
      result[key] = serializeApiResponse(property, seen);
    }
  }
  return result;
}

/** Applies the shared response contract to all HTTP response bodies. */
@Injectable()
export class JsonBigIntInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    return next.handle().pipe(map((data) => serializeApiResponse(data)));
  }
}
