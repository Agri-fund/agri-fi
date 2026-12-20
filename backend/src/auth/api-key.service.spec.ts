import { ApiKeyService } from './api-key.service';
import { Repository } from 'typeorm';
import { ApiKey } from './entities/api-key.entity';
import { UnauthorizedException } from '@nestjs/common';

describe('ApiKeyService', () => {
  let service: ApiKeyService;
  let repo: Partial<Repository<ApiKey>>;

  beforeEach(() => {
    repo = {
      create: jest.fn().mockImplementation((dto) => ({
        ...dto,
        id: 'key-uuid',
        createdAt: new Date(),
      })),
      save: jest.fn().mockImplementation((k) => Promise.resolve(k)),
      findOne: jest.fn(),
      find: jest.fn(),
    };
    service = new ApiKeyService(repo as Repository<ApiKey>);
  });

  it('generates a valid agfi_live_ key with sha256 hash', async () => {
    const res = await service.createApiKey('user-1', 'Test Bot', [
      'read:deals',
    ], ['deal-1']);
    expect(res.rawKey).toMatch(/^agfi_live_/);
    expect(res.scopes).toEqual(['read:deals']);
    expect(res.resourceIds).toEqual(['deal-1']);
  });

  it('hashes key deterministically', () => {
    const hash1 = service.hashKey('agfi_live_sample');
    const hash2 = service.hashKey('agfi_live_sample');
    expect(hash1).toBe(hash2);
  });

  it('returns only masked key metadata in management listings', async () => {
    repo.find = jest.fn().mockResolvedValue([
      {
        id: 'key-uuid',
        label: 'Integration',
        prefix: 'agfi_live_abc',
        hashedKey: 'secret-hash',
        scopes: ['read:deals'],
        resourceIds: ['deal-1'],
        createdAt: new Date(),
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      },
    ]);

    const [listed] = await service.listKeys('user-1');

    expect(listed.maskedKey).toBe('agfi_live_abc****');
    expect(listed.resourceIds).toEqual(['deal-1']);
    expect(listed).not.toHaveProperty('hashedKey');
  });

  it('rotates a key and revokes the previous key in one transaction', async () => {
    const current = {
      id: 'old-key',
      ownerId: 'user-1',
      label: 'Integration',
      scopes: ['read:deals'],
      resourceIds: ['deal-1'],
      expiresAt: null,
      revokedAt: null,
    } as ApiKey;
    const txRepository = {
      findOne: jest.fn().mockResolvedValue(current),
      create: jest.fn().mockImplementation((dto) => ({
        ...dto,
        id: 'new-key',
        createdAt: new Date(),
      })),
      save: jest.fn().mockImplementation((key) => Promise.resolve(key)),
    };
    const transaction = jest.fn(
      async (callback: (manager: any) => Promise<unknown>) =>
        callback({ getRepository: () => txRepository }),
    );
    (repo as any).manager = { transaction };

    const result = await service.rotateKey('user-1', 'old-key');

    expect(result.id).toBe('new-key');
    expect(result.resourceIds).toEqual(['deal-1']);
    expect(result.rawKey).toMatch(/^agfi_live_/);
    expect(current.revokedAt).toBeInstanceOf(Date);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(txRepository.save).toHaveBeenCalledTimes(2);
  });

  it('rejects a revoked key during validation', async () => {
    (repo.findOne as jest.Mock).mockResolvedValue(null);

    await expect(
      service.validateKey('agfi_live_revoked'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
