import { ForbiddenException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { KmsService } from './kms.service';

describe('KmsService scoped signing secrets (#1521)', () => {
  let service: KmsService;
  let auditService: { logEvent: jest.Mock };
  let configValues: Record<string, string>;
  let kmsSend: jest.Mock;

  beforeEach(() => {
    configValues = {
      STELLAR_NETWORK: 'testnet',
      KMS_KEY_ID: 'base-key-id',
      KMS_SIGNING_KEY_ALIAS_PREFIX: 'alias/agri-fi',
    };
    const config = {
      get: jest.fn((key: string, defaultValue?: unknown) =>
        key in configValues ? configValues[key] : defaultValue,
      ),
    };
    auditService = { logEvent: jest.fn().mockResolvedValue(undefined) };

    service = new KmsService(config as any, undefined, auditService as any);

    const storedKeys = new Map<string, { plain: Buffer; context: string }>();
    kmsSend = jest.fn(async (command: any) => {
      const input = command.input;
      if (input.KeySpec) {
        const plain = randomBytes(32);
        const blob = randomBytes(32);
        storedKeys.set(blob.toString('hex'), {
          plain,
          context: JSON.stringify(input.EncryptionContext ?? {}),
        });
        return { Plaintext: plain, CiphertextBlob: blob };
      }
      if (input.CiphertextBlob) {
        const record = storedKeys.get(
          Buffer.from(input.CiphertextBlob).toString('hex'),
        );
        if (!record) throw new Error('key not found');
        if (record.context !== JSON.stringify(input.EncryptionContext ?? {})) {
          throw new Error('AccessDenied: encryption context mismatch');
        }
        return { Plaintext: record.plain };
      }
      throw new Error('Unexpected KMS command');
    });
    (service as any).kmsClient = { send: kmsSend };
  });

  it('rejects a signing request from the wrong environment before calling KMS', async () => {
    await expect(
      service.encryptSigningSecret('S_SECRET', {
        environment: 'mainnet',
        purpose: 'escrow',
        dealId: 'deal-1',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(kmsSend).not.toHaveBeenCalled();
  });

  it('rejects cross-tenant and cross-deal decrypt requests', async () => {
    const encrypted = await service.encryptSigningSecret('S_ISSUER_SECRET', {
      environment: 'testnet',
      purpose: 'issuer',
      tenantId: 'tenant-a',
    });
    kmsSend.mockClear();

    await expect(
      service.decryptSigningSecret(encrypted, {
        environment: 'testnet',
        purpose: 'issuer',
        tenantId: 'tenant-b',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(kmsSend).not.toHaveBeenCalled();

    const dealEncrypted = await service.encryptSigningSecret('S_ESCROW', {
      environment: 'testnet',
      purpose: 'escrow',
      dealId: 'deal-1',
    });
    kmsSend.mockClear();
    await expect(
      service.decryptSigningSecret(dealEncrypted, {
        environment: 'testnet',
        purpose: 'escrow',
        dealId: 'deal-2',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(kmsSend).not.toHaveBeenCalled();
  });

  it('uses environment and tenant scoped key ids and encryption context', async () => {
    const encrypted = await service.encryptSigningSecret('S_SECRET_VALUE', {
      environment: 'testnet',
      purpose: 'issuer',
      tenantId: 'tenant-a',
    });
    const envelope = JSON.parse(encrypted);

    expect(envelope.keyId).toBe(
      'alias/agri-fi/testnet/tenant-tenant-a/issuer',
    );
    expect(envelope.scopeKey).toBe(
      'signing/testnet/tenant/tenant-a/issuer',
    );
    expect(envelope.encryptionContext).toEqual(
      expect.objectContaining({
        environment: 'testnet',
        purpose: 'issuer',
        tenantId: 'tenant-a',
      }),
    );

    const decryptCommand = kmsSend.mock.calls[0][0];
    expect(decryptCommand.input.KeyId).toBe(envelope.keyId);
    expect(decryptCommand.input.EncryptionContext).toEqual(
      envelope.encryptionContext,
    );

    await expect(
      service.decryptSigningSecret(encrypted, {
        environment: 'testnet',
        purpose: 'issuer',
        tenantId: 'tenant-a',
      }),
    ).resolves.toBe('S_SECRET_VALUE');
  });

  it('audits key use without logging secret material', async () => {
    const secret = 'S_TOP_SECRET_SIGNING_KEY';
    const encrypted = await service.encryptSigningSecret(secret, {
      environment: 'testnet',
      purpose: 'escrow',
      dealId: 'deal-audit',
    });
    await service.decryptSigningSecret(encrypted, {
      environment: 'testnet',
      purpose: 'escrow',
      dealId: 'deal-audit',
    });

    const logged = JSON.stringify(auditService.logEvent.mock.calls);
    expect(logged).not.toContain(secret);
    expect(auditService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'kms.signing_secret.encrypt',
        resourceType: 'signing_secret',
        metadata: expect.objectContaining({
          environment: 'testnet',
          purpose: 'escrow',
          dealId: 'deal-audit',
          success: true,
        }),
      }),
    );
    expect(auditService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'kms.signing_secret.decrypt' }),
    );
  });

  it('rotates to the new key id while the previous envelope stays recoverable', async () => {
    const scope = {
      environment: 'testnet',
      purpose: 'escrow' as const,
      dealId: 'deal-rotate',
    };
    const oldEnvelope = await service.encryptSigningSecret('S_ROTATE', scope);
    configValues.KMS_SIGNING_KEY_MAP = JSON.stringify({
      'signing/testnet/deal/deal-rotate/escrow':
        'alias/agri-fi/testnet/deal-deal-rotate/escrow/v2',
    });

    const rotated = await service.rotateSigningSecret(oldEnvelope, scope);
    const rotatedEnvelope = JSON.parse(rotated);

    expect(rotatedEnvelope.keyId).toBe(
      'alias/agri-fi/testnet/deal-deal-rotate/escrow/v2',
    );
    await expect(
      service.decryptSigningSecret(oldEnvelope, scope),
    ).resolves.toBe('S_ROTATE');
    await expect(
      service.decryptSigningSecret(rotated, scope),
    ).resolves.toBe('S_ROTATE');
    expect(auditService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'kms.signing_secret.rotate',
        metadata: expect.objectContaining({
          previousKeyId: 'alias/agri-fi/testnet/deal-deal-rotate/escrow',
          keyId: 'alias/agri-fi/testnet/deal-deal-rotate/escrow/v2',
        }),
      }),
    );
  });
});
