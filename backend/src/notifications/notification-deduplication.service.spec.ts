import { NotificationDeduplicationService } from './notification-deduplication.service';
import { NotificationsService } from './notifications.service';
import { SendGridProvider } from './providers/sendgrid.provider';
import * as sgMail from '@sendgrid/mail';

jest.mock('@sendgrid/mail', () => ({
  setApiKey: jest.fn(),
  send: jest.fn().mockResolvedValue([{ statusCode: 202 }]),
}));

describe('NotificationDeduplicationService (#1496)', () => {
  it('generates stable deduplication keys across retries and differentiates distinct events', () => {
    const keyAttempt1 = NotificationDeduplicationService.buildDeduplicationKey({
      channel: 'email',
      recipient: 'Investor@Example.com ',
      eventType: 'deal_funded',
      entityId: 'deal-123',
      content: 'Your deal is funded',
    });

    const keyAttempt2 = NotificationDeduplicationService.buildDeduplicationKey({
      channel: 'email',
      recipient: 'investor@example.com',
      eventType: 'DEAL_FUNDED',
      entityId: 'deal-123',
      content: 'Your deal is funded',
    });

    const keyDifferentDeal =
      NotificationDeduplicationService.buildDeduplicationKey({
        channel: 'email',
        recipient: 'investor@example.com',
        eventType: 'deal_funded',
        entityId: 'deal-456',
        content: 'Your deal is funded',
      });

    expect(keyAttempt1).toBe(keyAttempt2);
    expect(keyAttempt1).toMatch(/^notif:email:[a-f0-9]{32}$/);
    expect(keyAttempt1).not.toBe(keyDifferentDeal);
  });

  it('suppresses duplicate deliveries on queue retries and counts them accurately', async () => {
    const service = new NotificationDeduplicationService();
    const providerSend = jest.fn().mockResolvedValue('msg-id-1');

    const input = {
      channel: 'email' as const,
      recipient: 'farmer@example.com',
      eventType: 'kyc_verified',
      entityId: 'sub-99',
    };

    const first = await service.executeWithDeduplication(input, providerSend);
    const retry1 = await service.executeWithDeduplication(input, providerSend);
    const retry2 = await service.executeWithDeduplication(input, providerSend);

    expect(first.delivered).toBe(true);
    expect(first.suppressed).toBe(false);
    expect(retry1.delivered).toBe(false);
    expect(retry1.suppressed).toBe(true);
    expect(retry2.delivered).toBe(false);
    expect(retry2.suppressed).toBe(true);

    // Provider called exactly once with the stable idempotency identifier
    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(providerSend).toHaveBeenCalledWith(first.providerIdempotencyKey);

    // Metrics reflect 1 delivered and 2 suppressed
    const metrics = service.getMetrics();
    expect(metrics.deliveredCount).toBe(1);
    expect(metrics.suppressedCount).toBe(2);
    expect(metrics.byChannel.email).toEqual({
      delivered: 1,
      suppressed: 2,
      failed: 0,
    });

    // Delivery audit record remains unique and tracks suppression count
    const audit = await service.getAuditRecord(first.deduplicationKey);
    expect(audit).not.toBeNull();
    expect(audit?.id).toBe(first.auditId);
    expect(audit?.status).toBe('delivered');
    expect(audit?.attemptCount).toBe(1);
    expect(audit?.suppressedCount).toBe(2);
  });

  it('handles backfill after a failed delivery while keeping a single unique audit record', async () => {
    const service = new NotificationDeduplicationService();
    const providerSend = jest
      .fn()
      .mockRejectedValueOnce(new Error('SMTP 503 temporary outage'))
      .mockResolvedValueOnce('delivered-ok');

    const input = {
      channel: 'email' as const,
      recipient: 'buyer@example.com',
      eventType: 'payment_distributed',
      entityId: 'dist-77',
    };

    // Initial attempt fails transiently
    await expect(
      service.executeWithDeduplication(input, providerSend),
    ).rejects.toThrow('SMTP 503 temporary outage');

    const failedAudit = await service.getAuditRecord(
      NotificationDeduplicationService.buildDeduplicationKey(input),
    );
    expect(failedAudit?.status).toBe('failed');
    expect(failedAudit?.lastError).toBe('SMTP 503 temporary outage');

    // Backfill retries the failed notification and succeeds
    const backfill = await service.executeWithDeduplication(
      input,
      providerSend,
    );
    expect(backfill.delivered).toBe(true);
    expect(backfill.suppressed).toBe(false);
    expect(backfill.auditId).toBe(failedAudit?.id); // Same unique audit record

    // Subsequent replay after backfill is suppressed
    const replay = await service.executeWithDeduplication(input, providerSend);
    expect(replay.delivered).toBe(false);
    expect(replay.suppressed).toBe(true);
    expect(providerSend).toHaveBeenCalledTimes(2);

    const finalAudit = await service.getAuditRecord(backfill.deduplicationKey);
    expect(finalAudit?.status).toBe('delivered');
    expect(finalAudit?.attemptCount).toBe(2);
    expect(finalAudit?.suppressedCount).toBe(1);
  });

  it('handles replay of mixed historical and new notifications without duplicating delivered ones', async () => {
    const service = new NotificationDeduplicationService();
    const deliveredIds: string[] = [];

    const batch = [
      { entityId: 'deal-1', recipient: 'a@example.com' },
      { entityId: 'deal-2', recipient: 'b@example.com' },
    ];

    for (const item of batch) {
      await service.executeWithDeduplication(
        {
          channel: 'email',
          recipient: item.recipient,
          eventType: 'deal_completed',
          entityId: item.entityId,
        },
        async () => {
          deliveredIds.push(item.entityId);
        },
      );
    }

    // Replay includes deal-1, deal-2 (already delivered) plus deal-3 (new)
    const replayBatch = [
      ...batch,
      { entityId: 'deal-3', recipient: 'c@example.com' },
    ];
    for (const item of replayBatch) {
      await service.executeWithDeduplication(
        {
          channel: 'email',
          recipient: item.recipient,
          eventType: 'deal_completed',
          entityId: item.entityId,
        },
        async () => {
          deliveredIds.push(item.entityId);
        },
      );
    }

    expect(deliveredIds).toEqual(['deal-1', 'deal-2', 'deal-3']);
    expect(service.getMetrics().deliveredCount).toBe(3);
    expect(service.getMetrics().suppressedCount).toBe(2);
  });

  it('suppresses concurrent duplicate inserts when the database raises unique violation 23505', async () => {
    const existingRecord: any = {
      id: 'audit-uuid-1',
      deduplicationKey: 'notif:email:race-key',
      channel: 'email',
      recipient: 'race@example.com',
      eventType: 'deal_funded',
      providerIdempotencyKey: 'notif:email:race-key',
      status: 'pending',
      attemptCount: 1,
      suppressedCount: 0,
    };

    const mockRepo: any = {
      findOne: jest
        .fn()
        .mockResolvedValueOnce(null) // initial lookup misses before concurrent insert
        .mockResolvedValueOnce(existingRecord), // post-conflict lookup finds winner
      create: jest.fn((x) => x),
      insert: jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('duplicate'), { code: '23505' }),
        ),
      save: jest.fn(async (x) => x),
    };

    const service = new NotificationDeduplicationService(mockRepo);
    const providerSend = jest.fn();

    const res = await service.executeWithDeduplication(
      {
        deduplicationKey: 'notif:email:race-key',
        channel: 'email',
        recipient: 'race@example.com',
        eventType: 'deal_funded',
      },
      providerSend,
    );

    expect(res.delivered).toBe(false);
    expect(res.suppressed).toBe(true);
    expect(providerSend).not.toHaveBeenCalled();
    expect(existingRecord.suppressedCount).toBe(1);
    expect(service.getMetrics().suppressedCount).toBe(1);
  });

  it('passes idempotency headers to SMTP transporter and suppresses duplicate sendEmail retries', async () => {
    const dedup = new NotificationDeduplicationService();
    const configService: any = {
      get: jest.fn((key: string, def?: string) => {
        if (key === 'NOTIFICATIONS_ENABLED') return 'true';
        if (key === 'SMTP_HOST') return 'localhost';
        if (key === 'SMTP_PORT') return '1025';
        return def ?? '';
      }),
    };
    const logger: any = {
      setContext: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    };
    const smsProvider = { sendSMS: jest.fn().mockResolvedValue(undefined) };

    const notifications = new NotificationsService(
      configService,
      logger,
      {} as any,
      undefined,
      smsProvider,
      undefined,
      undefined,
      dedup,
    );
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: 'ok' });
    (notifications as any).transporter = { sendMail: sendMailMock };

    const dedupKey = NotificationDeduplicationService.buildDeduplicationKey({
      channel: 'email',
      recipient: 'investor@example.com',
      eventType: 'kyc_verified',
      entityId: 'user-1',
    });

    await notifications.sendEmail(
      'investor@example.com',
      'KYC Approved',
      'Approved',
      '<p>Approved</p>',
      { deduplicationKey: dedupKey, eventType: 'kyc_verified' },
    );
    await notifications.sendEmail(
      'investor@example.com',
      'KYC Approved',
      'Approved',
      '<p>Approved</p>',
      { deduplicationKey: dedupKey, eventType: 'kyc_verified' },
    );

    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-Idempotency-Key': dedupKey,
          'Message-ID': expect.stringContaining('@agri-fi.local'),
        }),
      }),
    );

    // Also verify SMS idempotency identifier propagation and suppression
    const smsKey = NotificationDeduplicationService.buildDeduplicationKey({
      channel: 'sms',
      recipient: '+2348012345678',
      eventType: 'payment_distributed',
      entityId: 'dist-1',
    });
    await notifications.sendSMS('user-1', '+2348012345678', 'Paid!', {
      deduplicationKey: smsKey,
      notificationType: 'payment_distributed',
    });
    await notifications.sendSMS('user-1', '+2348012345678', 'Paid!', {
      deduplicationKey: smsKey,
      notificationType: 'payment_distributed',
    });

    expect(smsProvider.sendSMS).toHaveBeenCalledTimes(1);
    expect(smsProvider.sendSMS).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: smsKey,
      }),
    );
  });

  it('passes idempotency key to SendGrid headers and customArgs', async () => {
    const config: any = {
      get: jest.fn((key: string, def?: string) => {
        if (key === 'SENDGRID_API_KEY') return 'SG.test-key';
        if (key === 'SENDGRID_FROM_EMAIL') return 'noreply@agri-fi.com';
        return def ?? '';
      }),
    };
    const provider = new SendGridProvider(config);

    await provider.sendEmail({
      to: 'user@example.com',
      subject: 'Deal Funded',
      text: 'Your deal is funded',
      idempotencyKey: 'notif:email:abc123',
    });

    expect(sgMail.send).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: { 'X-Idempotency-Key': 'notif:email:abc123' },
        customArgs: { idempotency_key: 'notif:email:abc123' },
      }),
    );
  });
});
