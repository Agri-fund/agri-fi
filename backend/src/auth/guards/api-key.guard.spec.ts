import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiKeyService } from '../api-key.service';
import { ApiKeyGuard } from './api-key.guard';

describe('ApiKeyGuard', () => {
  let guard: ApiKeyGuard;
  let apiKeyService: jest.Mocked<Pick<ApiKeyService, 'validateKey'>>;
  let reflector: jest.Mocked<Pick<Reflector, 'getAllAndOverride'>>;

  beforeEach(() => {
    apiKeyService = { validateKey: jest.fn() };
    reflector = { getAllAndOverride: jest.fn() };
    guard = new ApiKeyGuard(apiKeyService as any, reflector as any);
  });

  function createMockContext(
    headers: Record<string, string>,
    method = 'GET',
    params: Record<string, string> = {},
  ): ExecutionContext {
    const request = { headers, method, params };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as any;
  }

  it('rejects a missing API key', async () => {
    await expect(guard.canActivate(createMockContext({}))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('attaches the validated key and owner when its scope and resource match', async () => {
    const key = {
      id: 'key-1',
      ownerId: 'owner-1',
      scopes: ['read:deals'],
      resourceIds: ['deal-1'],
    } as any;
    apiKeyService.validateKey.mockResolvedValue(key);
    reflector.getAllAndOverride.mockReturnValue(['read:deals'] as any);

    const context = createMockContext(
      { 'x-api-key': 'agfi_live_valid' },
      'GET',
      { id: 'deal-1' },
    );

    await expect(guard.canActivate(context)).resolves.toBe(true);
    const request = context.switchToHttp().getRequest() as any;
    expect(apiKeyService.validateKey).toHaveBeenCalledWith('agfi_live_valid');
    expect(request.apiKey).toBe(key);
    expect(request.user).toEqual({ id: 'owner-1' });
  });

  it('rejects a scope escalation to another operation', async () => {
    apiKeyService.validateKey.mockResolvedValue({
      scopes: ['read:deals'],
      resourceIds: ['deal-1'],
    } as any);
    reflector.getAllAndOverride.mockReturnValue(['read:deals'] as any);

    await expect(
      guard.canActivate(
        createMockContext({ 'x-api-key': 'agfi_live_valid' }, 'POST'),
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects access to an ungranted resource', async () => {
    apiKeyService.validateKey.mockResolvedValue({
      scopes: ['read:deals'],
      resourceIds: ['deal-1'],
    } as any);
    reflector.getAllAndOverride.mockReturnValue(['read:deals'] as any);

    await expect(
      guard.canActivate(
        createMockContext(
          { 'x-api-key': 'agfi_live_valid' },
          'GET',
          { id: 'deal-2' },
        ),
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('accepts a Bearer API key in the authorization header', async () => {
    apiKeyService.validateKey.mockResolvedValue({
      id: 'key-1',
      ownerId: 'owner-1',
      scopes: ['read:deals'],
      resourceIds: [],
    } as any);
    reflector.getAllAndOverride.mockReturnValue(['read:deals'] as any);

    await guard.canActivate(
      createMockContext({
        authorization: 'Bearer agfi_live_bearer-key',
      }),
    );
    expect(apiKeyService.validateKey).toHaveBeenCalledWith(
      'agfi_live_bearer-key',
    );
  });

  it('propagates revoked-key rejection from the persistent validator', async () => {
    apiKeyService.validateKey.mockRejectedValue(
      new UnauthorizedException('Invalid or revoked API key'),
    );

    await expect(
      guard.canActivate(
        createMockContext({ 'x-api-key': 'agfi_live_revoked' }),
      ),
    ).rejects.toThrow(UnauthorizedException);
  });
});
