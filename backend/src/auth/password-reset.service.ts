import {
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { randomBytes, createHash } from 'crypto';
import * as argon2 from 'argon2';
import { User } from './entities/user.entity';
import { QueueService } from '../queue/queue.service';
import { AuditService } from '../audit/audit.service';

const TOKEN_TTL_MS = 15 * 60 * 1000;
const DEFAULT_RESPONSE_FLOOR_MS = 300;
const GENERIC_REQUEST_MESSAGE =
  'If an account with that email exists, a password reset link has been sent.';

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly queueService: QueueService,
    private readonly auditService: AuditService,
    private readonly config: ConfigService,
  ) {}

  async requestReset(email: string): Promise<{ message: string }> {
    const startedAt = Date.now();
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.userRepository.findOne({
      where: { email: normalizedEmail },
    });

    if (user && !user.deletedAt) {
      try {
        const token = randomBytes(32).toString('base64url');
        user.passwordResetTokenHash = this.hashToken(token);
        user.passwordResetExpiresAt = new Date(Date.now() + TOKEN_TTL_MS);
        await this.userRepository.save(user);

        const baseUrl = this.config.get<string>(
          'APP_BASE_URL',
          'http://localhost:3001',
        );
        await this.queueService.emit('email.notification', {
          type: 'password_reset',
          userId: user.id,
          token,
          resetUrl: `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`,
          expiresInMinutes: TOKEN_TTL_MS / 60_000,
          userName: user.fullName ?? 'there',
        });
      } catch (error) {
        const errorType =
          error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(
          `Password reset dispatch failed (${errorType}); keeping the response opaque.`,
        );
      }
    }

    await this.auditService.logEvent({
      action: 'auth.password_reset.requested',
      route: 'POST /api/v1/auth/password-reset/request',
      statusCode: 202,
      requestDetails: { accepted: true },
    });

    await this.waitForResponseFloor(startedAt);
    return { message: GENERIC_REQUEST_MESSAGE };
  }

  async completeReset(
    token: string,
    newPassword: string,
  ): Promise<{ message: string }> {
    const tokenHash = this.hashToken(token);
    const passwordHash = await argon2.hash(newPassword, {
      type: argon2.argon2id,
    });
    const result = await this.userRepository
      .createQueryBuilder()
      .update(User)
      .set({
        passwordHash,
        passwordResetTokenHash: null,
        passwordResetExpiresAt: null,
        tokenVersion: () => '"token_version" + 1',
      })
      .where('"password_reset_token_hash" = :tokenHash', { tokenHash })
      .andWhere('"password_reset_expires_at" > :now', { now: new Date() })
      .andWhere('"deleted_at" IS NULL')
      .execute();

    if (!result.affected) {
      await this.auditService.logEvent({
        action: 'auth.password_reset.rejected',
        route: 'POST /api/v1/auth/password-reset/complete',
        statusCode: 400,
        requestDetails: { reason: 'invalid_or_expired_token' },
      });
      throw new BadRequestException('Invalid or expired password reset token.');
    }

    await this.auditService.logEvent({
      action: 'auth.password_reset.completed',
      route: 'POST /api/v1/auth/password-reset/complete',
      statusCode: 200,
      requestDetails: { passwordChanged: true },
    });

    return { message: 'Password has been reset successfully.' };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private async waitForResponseFloor(startedAt: number): Promise<void> {
    const configuredFloor = Number(
      this.config.get(
        'PASSWORD_RESET_MIN_RESPONSE_MS',
        DEFAULT_RESPONSE_FLOOR_MS,
      ),
    );
    const floor =
      Number.isInteger(configuredFloor) && configuredFloor >= 0
        ? configuredFloor
        : DEFAULT_RESPONSE_FLOOR_MS;
    const remaining = floor - (Date.now() - startedAt);
    if (remaining > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remaining));
    }
  }
}
