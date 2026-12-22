import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { User } from './entities/user.entity';
import { ROLES_KEY } from './decorators/roles.decorator';

export interface RoleDeniedAuditEvent {
  type: 'authz.denied';
  reason: 'MISSING_USER' | 'MISSING_ROLE' | 'MALFORMED_ROLE' | 'ROLE_REQUIRED';
  requiredRoles: string[];
  actualRole: unknown;
  userId?: string;
  tenantId?: string;
  method?: string;
  path?: string;
  handler?: string;
  timestamp: string;
}

export type RoleDeniedAuditSink = (event: RoleDeniedAuditEvent) => void;

const defaultAuditSink: RoleDeniedAuditSink = (event) => {
  // Structured audit log for denied authorization attempts.
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify(event));
};

@Injectable()
export class RolesGuard implements CanActivate {
  private readonly auditSink: RoleDeniedAuditSink;

  constructor(
    private readonly reflector: Reflector,
    auditSink?: RoleDeniedAuditSink,
  ) {
    this.auditSink = auditSink ?? defaultAuditSink;
  }

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required?.length) return true;

    const request = context.switchToHttp().getRequest<{
      user?: User;
      method?: string;
      path?: string;
      url?: string;
    }>();
    const user = request?.user;

    if (!user) {
      this.recordDenial(context, request, required, undefined, 'MISSING_USER');
      throw new UnauthorizedException({
        code: 'AUTHENTICATION_REQUIRED',
        message: 'Authentication is required to perform this action.',
      });
    }

    const role = (user as { role?: unknown }).role;

    if (role === undefined || role === null || role === '') {
      this.recordDenial(context, request, required, role, 'MISSING_ROLE');
      throw new ForbiddenException({
        code: 'ROLE_REQUIRED',
        message: `Only ${required.join(' or ')} can perform this action.`,
      });
    }

    if (typeof role !== 'string' || role.trim() !== role || role.length > 64) {
      this.recordDenial(context, request, required, role, 'MALFORMED_ROLE');
      throw new ForbiddenException({
        code: 'ROLE_REQUIRED',
        message: `Only ${required.join(' or ')} can perform this action.`,
      });
    }

    if (!required.includes(role)) {
      this.recordDenial(context, request, required, role, 'ROLE_REQUIRED');
      throw new ForbiddenException({
        code: 'ROLE_REQUIRED',
        message: `Only ${required.join(' or ')} can perform this action.`,
      });
    }

    return true;
  }

  private recordDenial(
    context: ExecutionContext,
    request: {
      user?: User;
      method?: string;
      path?: string;
      url?: string;
    },
    requiredRoles: string[],
    actualRole: unknown,
    reason: RoleDeniedAuditEvent['reason'],
  ): void {
    const user = request?.user as
      | (User & { id?: string; tenantId?: string })
      | undefined;
    const handler = context.getHandler?.();
    const event: RoleDeniedAuditEvent = {
      type: 'authz.denied',
      reason,
      requiredRoles: [...requiredRoles],
      actualRole: typeof actualRole === 'string' ? actualRole : undefined,
      userId: user?.id,
      tenantId: user?.tenantId,
      method: request?.method,
      path: request?.path ?? request?.url,
      handler: handler?.name,
      timestamp: new Date().toISOString(),
    };
    try {
      this.auditSink(event);
    } catch {
      // Audit failures must never mask the authorization decision.
    }
  }
}