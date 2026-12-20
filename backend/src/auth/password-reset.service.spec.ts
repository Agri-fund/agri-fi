import { BadRequestException } from '@nestjs/common';
import { PasswordResetService } from './password-reset.service';

describe('PasswordResetService', () => {
  let service: PasswordResetService;
  let userRepository: any;
  let queueService: { emit: jest.Mock };
  let auditService: { logEvent: jest.Mock };
  let queryBuilder: any;

  beforeEach(() => {
    queryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn(),
    };
    userRepository = {
      findOne: jest.fn(),
      save: jest.fn((user) => Promise.resolve(user)),
      createQueryBuilder: jest.fn(() => queryBuilder),
    };
    queueService = { emit: jest.fn().mockResolvedValue(undefined) };
    auditService = { logEvent: jest.fn().mockResolvedValue(null) };
    service = new PasswordResetService(
      userRepository,
      queueService as any,
      auditService as any,
      { get: (_key: string, fallback: unknown) => fallback ?? 0 } as any,
    );
    jest.spyOn(global, 'setTimeout').mockImplementation((callback: any) => {
      callback();
      return 0 as any;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the same response for existing and unknown email addresses', async () => {
    userRepository.findOne
      .mockResolvedValueOnce({
        id: 'user-1',
        email: 'known@example.com',
        fullName: 'Known User',
        deletedAt: null,
      })
      .mockResolvedValueOnce(null);

    const known = await service.requestReset(' Known@Example.com ');
    const unknown = await service.requestReset('unknown@example.com');

    expect(known).toEqual(unknown);
    expect(known.message).toMatch(/If an account with that email exists/);
    expect(queueService.emit).toHaveBeenCalledTimes(1);
    expect(userRepository.findOne).toHaveBeenNthCalledWith(1, {
      where: { email: 'known@example.com' },
    });
    expect(auditService.logEvent).toHaveBeenCalledTimes(2);
    expect(auditService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.password_reset.requested',
        statusCode: 202,
        requestDetails: { accepted: true },
      }),
    );
  });

  it('stores only a token hash and queues a short-lived reset link', async () => {
    const user = {
      id: 'user-1',
      email: 'user@example.com',
      fullName: 'User',
      deletedAt: null,
    };
    userRepository.findOne.mockResolvedValue(user);

    await service.requestReset(user.email);

    expect(user.passwordResetTokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(user.passwordResetTokenHash).not.toBe(
      (queueService.emit.mock.calls[0][1] as { token: string }).token,
    );
    expect(user.passwordResetExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(user.passwordResetExpiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 15 * 60 * 1000,
    );
    expect(queueService.emit).toHaveBeenCalledWith(
      'email.notification',
      expect.objectContaining({
        type: 'password_reset',
        userId: user.id,
        expiresInMinutes: 15,
      }),
    );
  });

  it('consumes a reset token once and invalidates prior sessions', async () => {
    queryBuilder.execute
      .mockResolvedValueOnce({ affected: 1 })
      .mockResolvedValueOnce({ affected: 0 });

    await expect(
      service.completeReset('one-time-token', 'New-password-123'),
    ).resolves.toEqual({ message: 'Password has been reset successfully.' });

    expect(queryBuilder.set).toHaveBeenCalledWith(
      expect.objectContaining({
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        tokenVersion: expect.any(Function),
      }),
    );
    expect(
      (queryBuilder.set.mock.calls[0][0].tokenVersion as () => string)(),
    ).toBe('"token_version" + 1');
    await expect(
      service.completeReset('one-time-token', 'Another-password-123'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects expired tokens without changing the password', async () => {
    queryBuilder.execute.mockResolvedValue({ affected: 0 });

    await expect(
      service.completeReset('expired-token', 'New-password-123'),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      '"password_reset_expires_at" > :now',
      expect.objectContaining({ now: expect.any(Date) }),
    );
    expect(auditService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.password_reset.rejected',
        requestDetails: { reason: 'invalid_or_expired_token' },
      }),
    );
  });
});
