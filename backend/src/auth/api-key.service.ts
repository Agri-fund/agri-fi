import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull } from 'typeorm';
import * as crypto from 'crypto';
import { ApiKey, ApiKeyScope } from './entities/api-key.entity';

export interface GeneratedApiKeyResponse {
  id: string;
  label: string;
  rawKey: string;
  prefix: string;
  scopes: ApiKeyScope[];
  resourceIds: string[];
  createdAt: Date;
  expiresAt: Date | null;
}

export interface MaskedApiKey {
  id: string;
  label: string;
  prefix: string;
  maskedKey: string;
  scopes: ApiKeyScope[];
  resourceIds: string[];
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

@Injectable()
export class ApiKeyService {
  constructor(
    @InjectRepository(ApiKey)
    private readonly apiKeyRepository: Repository<ApiKey>,
  ) {}

  public hashKey(rawKey: string): string {
    return crypto.createHash('sha256').update(rawKey).digest('hex');
  }

  async createApiKey(
    ownerId: string,
    label: string,
    scopes: ApiKeyScope[],
    resourceIds: string[] = [],
    expiresInDays?: number,
  ): Promise<GeneratedApiKeyResponse> {
    const expiresAt = expiresInDays
      ? new Date(Date.now() + expiresInDays * 86_400_000)
      : null;
    return this.createKeyWithRepository(
      this.apiKeyRepository,
      ownerId,
      label,
      scopes,
      resourceIds,
      expiresAt,
    );
  }

  async validateKey(rawKey: string): Promise<ApiKey> {
    if (!rawKey || !rawKey.startsWith('agfi_live_')) {
      throw new UnauthorizedException('Invalid API key format');
    }

    const hashedKey = this.hashKey(rawKey);
    const apiKey = await this.apiKeyRepository.findOne({
      where: {
        hashedKey,
        revokedAt: IsNull(),
      },
    });

    if (!apiKey) {
      throw new UnauthorizedException('Invalid or revoked API key');
    }

    if (apiKey.expiresAt && apiKey.expiresAt < new Date()) {
      throw new UnauthorizedException('API key has expired');
    }

    // Update last used timestamp
    apiKey.lastUsedAt = new Date();
    await this.apiKeyRepository.save(apiKey);

    return apiKey;
  }

  async listKeys(ownerId: string): Promise<MaskedApiKey[]> {
    const keys = await this.apiKeyRepository.find({
      where: { ownerId },
      order: { createdAt: 'DESC' },
    });
    return keys.map((key) => ({
      id: key.id,
      label: key.label,
      prefix: key.prefix,
      maskedKey: `${key.prefix}****`,
      scopes: key.scopes,
      resourceIds: key.resourceIds ?? [],
      createdAt: key.createdAt,
      expiresAt: key.expiresAt,
      lastUsedAt: key.lastUsedAt,
      revokedAt: key.revokedAt,
    }));
  }

  async rotateKey(
    ownerId: string,
    keyId: string,
  ): Promise<GeneratedApiKeyResponse> {
    return this.apiKeyRepository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(ApiKey);
      const current = await repository.findOne({
        where: { id: keyId, ownerId, revokedAt: IsNull() },
      });
      if (!current) {
        throw new NotFoundException(`Active API key with ID ${keyId} not found`);
      }

      if (current.expiresAt && current.expiresAt <= new Date()) {
        throw new UnauthorizedException('API key has expired');
      }
      const rotated = await this.createKeyWithRepository(
        repository,
        ownerId,
        current.label,
        current.scopes,
        current.resourceIds ?? [],
        current.expiresAt,
      );
      current.revokedAt = new Date();
      await repository.save(current);
      return rotated;
    });
  }

  async revokeKey(ownerId: string, keyId: string): Promise<void> {
    const apiKey = await this.apiKeyRepository.findOne({
      where: { id: keyId, ownerId },
    });

    if (!apiKey) {
      throw new NotFoundException(`API key with ID ${keyId} not found`);
    }

    apiKey.revokedAt = new Date();
    await this.apiKeyRepository.save(apiKey);
  }

  private async createKeyWithRepository(
    repository: Repository<ApiKey>,
    ownerId: string,
    label: string,
    scopes: ApiKeyScope[],
    resourceIds: string[],
    expiresAt: Date | null,
  ): Promise<GeneratedApiKeyResponse> {
    const rawKey = `agfi_live_${crypto.randomBytes(32).toString('base64url')}`;
    const apiKey = repository.create({
      hashedKey: this.hashKey(rawKey),
      prefix: rawKey.substring(0, 14),
      label,
      ownerId,
      scopes,
      resourceIds,
      expiresAt,
      lastUsedAt: null,
      revokedAt: null,
    });
    const saved = await repository.save(apiKey);
    return {
      id: saved.id,
      label: saved.label,
      rawKey,
      prefix: saved.prefix,
      scopes: saved.scopes,
      resourceIds: saved.resourceIds ?? [],
      createdAt: saved.createdAt,
      expiresAt: saved.expiresAt,
    };
  }
}
