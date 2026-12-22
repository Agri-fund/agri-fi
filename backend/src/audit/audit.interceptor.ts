import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AuditService } from './audit.service';
import {
  auditRetentionPeriod,
  auditRetentionUntil,
  classifyAuditLog,
} from './audit-retention-policy';
import { maskSensitiveValue } from './audit-export-masking';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(private readonly auditService: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const httpContext = context.switchToHttp();
    const req = httpContext.getRequest();
    const res = httpContext.getResponse();

    if (!req) {
      return next.handle();
    }

    const route = `${req.method || 'GET'} ${req.originalUrl || req.url || '/'}`;
    const action = req.method || 'GET';
    const resourceType = String(req.originalUrl || req.url || '/')
      .split('?')[0]
      .split('/')
      .filter(Boolean)
      .find((segment: string) => !['api', 'v1'].includes(segment)) ?? null;
    const resourceId = req.params?.id ? String(req.params.id) : null;
    const complianceDomain = req.user?.complianceDomain ?? null;
    const logType = classifyAuditLog(route);
    const actorId =
      req.user?.id || req.user?.sub || req.headers?.['x-actor-id'] || null;
    const actorRole =
      req.user?.role ||
      req.user?.email ||
      req.headers?.['x-actor-role'] ||
      null;
    const authorizationDenied =
      req.authorizationDenied === true ||
      req.authzDenied === true ||
      req.authorizationDecision?.allowed === false ||
      req.authorizationDecision?.denied === true;

    const requestDetails = {
      params: this.sanitizeBody(req.params ?? {}),
      query: this.sanitizeBody(req.query ?? {}),
      body: this.sanitizeBody(req.body),
      ip: req.ip || req.socket?.remoteAddress,
      userAgent: req.get ? req.get('user-agent') : req.headers?.['user-agent'],
    };

    return next.handle().pipe(
      tap({
        next: () => {
          const statusCode = res?.statusCode || 200;
          void this.auditService.logEvent({
            actorId,
            actorRole,
            route,
            action,
            resourceType,
            resourceId,
            complianceDomain,
            statusCode,
            logType,
            retentionPeriod: auditRetentionPeriod(logType),
            retentionUntil: auditRetentionUntil(logType),
            requestDetails,
          });
        },
        error: (err) => {
          const statusCode = err?.status || err?.statusCode || 500;
          const denied =
            authorizationDenied ||
            statusCode === 401 ||
            statusCode === 403 ||
            err?.name === 'ForbiddenException' ||
            err?.name === 'UnauthorizedException';
          void this.auditService.logEvent({
            actorId,
            actorRole,
            route,
            action,
            resourceType,
            resourceId,
            complianceDomain,
            statusCode,
            logType,
            retentionPeriod: auditRetentionPeriod(logType),
            retentionUntil: auditRetentionUntil(logType),
            requestDetails: {
              ...requestDetails,
              error: err?.message || String(err),
              ...(denied
                ? {
                    accessDenied: true,
                    denialReason:
                      req.authorizationDecision?.reason ||
                      err?.message ||
                      'authorization_denied',
                    requiredRoles:
                      req.authorizationDecision?.requiredRoles ?? null,
                    actorRole,
                    actorId,
                    route,
                    statusCode,
                  }
                : {}),
            },
          });
        },
      }),
    );
  }

  private sanitizeBody(body: any): any {
    if (body === null || body === undefined) return body;
    if (Array.isArray(body)) {
      return body.map((item) => this.sanitizeBody(item));
    }
    if (typeof body !== 'object') {
      return maskSensitiveValue(body);
    }
    const clone: Record<string, any> = {};
    for (const key of Object.keys(body)) {
      clone[key] = this.sanitizeBody(body[key]);
    }
    return clone;
  }
}
