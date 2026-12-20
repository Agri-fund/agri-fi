import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiKeyService } from '../api-key.service';
import { ApiKeyScope } from '../entities/api-key.entity';
import { API_KEY_SCOPES_KEY } from '../decorators/api-key-scopes.decorator';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly apiKeyService: ApiKeyService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const header = request.headers['x-api-key'] ?? request.headers.authorization;
    if (typeof header !== 'string' || !header) {
      throw new UnauthorizedException('API key is required');
    }

    const rawKey = header.startsWith('Bearer ') ? header.slice(7).trim() : header;
    const apiKey = await this.apiKeyService.validateKey(rawKey);
    const requiredScopes =
      this.reflector.getAllAndOverride<ApiKeyScope[]>(API_KEY_SCOPES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    if (
      requiredScopes.length === 0 ||
      !requiredScopes.every((scope) => apiKey.scopes.includes(scope))
    ) {
      throw new ForbiddenException('Insufficient API key permissions');
    }

    const method = String(request.method ?? 'GET').toUpperCase();
    const operation = ['GET', 'HEAD', 'OPTIONS'].includes(method)
      ? 'read'
      : 'write';
    const mismatchedScope = requiredScopes.some((scope) => {
      if (scope === 'webhook:manage') return false;
      if (scope === 'read:usage') return operation !== 'read';
      return !scope.startsWith(`${operation}:`);
    });
    if (mismatchedScope) {
      throw new ForbiddenException(
        `API key scope does not grant ${operation} access`,
      );
    }

    const requestedResourceId =
      request.params?.resourceId ?? request.params?.dealId ?? request.params?.id;
    if (
      typeof requestedResourceId === 'string' &&
      !(apiKey.resourceIds ?? []).includes(requestedResourceId)
    ) {
      throw new ForbiddenException(
        'API key does not grant access to this resource',
      );
    }

    request.apiKey = apiKey;
    request.user = { id: apiKey.ownerId };
    return true;
  }
}
