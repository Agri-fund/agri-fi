import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PinoLogger } from 'nestjs-pino';
import { User } from '../auth/entities/user.entity';
import type {
  AccreditationTier,
  AccreditationStatus,
} from '../auth/entities/user.entity';
import { NotificationsService } from '../notifications/notifications.service';

export interface SelfCertificationDto {
  /** The investor's signed declaration text. */
  declaration: string;
  /** Optional URL of a supporting document (e.g. broker letter, net-worth statement). */
  documentUrl?: string;
  /** Target tier: 'accredited' or 'institutional'. */
  targetTier: 'accredited' | 'institutional';
}

export interface AccreditationReviewDto {
  approved: boolean;
  rejectionReason?: string;
}

/** Two-year TTL for accreditation approvals. */
const ACCREDITATION_TTL_YEARS = 2;
const ACCREDITATION_EXPIRY_REMINDER_DAYS = 30;

@Injectable()
export class AccreditationService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(AccreditationService.name);
  }

  /**
   * Submit a self-certification accreditation application.
   * Investors can apply for 'accredited' or 'institutional' tier.
   * Institutional applications go to an admin review queue.
   * Accredited applications are auto-approved on self-certification.
   */
  async submitSelfCertification(
    userId: string,
    dto: SelfCertificationDto,
  ): Promise<User> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');

    if (user.role !== 'investor') {
      throw new ForbiddenException({
        code: 'NOT_INVESTOR',
        message: 'Only investors can apply for accreditation.',
      });
    }

    if (user.accreditationStatus === 'pending') {
      throw new ConflictException({
        code: 'APPLICATION_PENDING',
        message: 'An accreditation application is already pending review.',
      });
    }

    if (
      user.accreditationStatus === 'approved' &&
      user.accreditationTier === dto.targetTier
    ) {
      throw new ConflictException({
        code: 'ALREADY_ACCREDITED',
        message: `You already have ${dto.targetTier} accreditation.`,
      });
    }

    if (!dto.declaration || dto.declaration.trim().length < 20) {
      throw new BadRequestException({
        code: 'DECLARATION_REQUIRED',
        message: 'A signed declaration of at least 20 characters is required.',
      });
    }

    const now = new Date();

    // Accredited tier: auto-approve on self-certification.
    // Institutional tier: place in pending queue for admin review.
    if (dto.targetTier === 'accredited') {
      const expiresAt = new Date(now);
      expiresAt.setFullYear(expiresAt.getFullYear() + ACCREDITATION_TTL_YEARS);

      Object.assign(user, {
        accreditationTier: 'accredited' as AccreditationTier,
        accreditationStatus: 'approved' as AccreditationStatus,
        accreditationSubmittedAt: now,
        accreditationApprovedAt: now,
        accreditationExpiresAt: expiresAt,
        accreditationDeclaration: dto.declaration.trim(),
        accreditationDocumentUrl: dto.documentUrl ?? null,
        accreditationRejectionReason: null,
      });
    } else {
      // institutional — queue for admin review
      Object.assign(user, {
        accreditationTier: user.accreditationTier, // keep existing until approved
        accreditationStatus: 'pending' as AccreditationStatus,
        accreditationSubmittedAt: now,
        accreditationDeclaration: dto.declaration.trim(),
        accreditationDocumentUrl: dto.documentUrl ?? null,
        accreditationRejectionReason: null,
      });
    }

    return this.userRepo.save(user);
  }

  /**
   * Admin: approve or reject a pending accreditation application.
   */
  async reviewApplication(
    userId: string,
    dto: AccreditationReviewDto,
  ): Promise<User> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');

    if (user.accreditationStatus !== 'pending') {
      throw new BadRequestException({
        code: 'NOT_PENDING',
        message: 'This user does not have a pending accreditation application.',
      });
    }

    const now = new Date();

    if (dto.approved) {
      const expiresAt = new Date(now);
      expiresAt.setFullYear(expiresAt.getFullYear() + ACCREDITATION_TTL_YEARS);

      Object.assign(user, {
        accreditationTier: 'institutional' as AccreditationTier,
        accreditationStatus: 'approved' as AccreditationStatus,
        accreditationApprovedAt: now,
        accreditationExpiresAt: expiresAt,
        accreditationRejectionReason: null,
      });
    } else {
      Object.assign(user, {
        accreditationStatus: 'rejected' as AccreditationStatus,
        accreditationRejectionReason: dto.rejectionReason ?? null,
      });
    }

    const savedUser = await this.userRepo.save(user);
    if (!dto.approved) {
      await this.sendRejectionEmail(savedUser);
    }
    return savedUser;
  }

  /**
   * Returns all users with a pending accreditation application (admin review queue).
   *
   * The accreditation declaration text is PII (it may contain sensitive
   * financial disclosures) and is therefore never returned by list queries.
   * Authorized reviewers must fetch it via `getApplicationForReview`.
   */
  async getPendingApplications(): Promise<User[]> {
    const users = await this.userRepo.find({
      where: { accreditationStatus: 'pending' },
      order: { accreditationSubmittedAt: 'ASC' },
    });

    return users.map((user) => this.redactDeclaration(user));
  }

  /**
   * Returns the full accreditation application for a single user, including
   * the raw `accreditationDeclaration` text. Intended only for authorized
   * compliance reviewers.
   *
   * Accessing the declaration text is recorded as an audit log event.
   */
  async getApplicationForReview(
    userId: string,
    reviewerId: string,
  ): Promise<User> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');

    const accessedAt = new Date().toISOString();
    this.logger.info(
      {
        event: 'accreditation.declaration.accessed',
        reviewerId,
        targetUserId: user.id,
        timestamp: accessedAt,
      },
      'Accreditation declaration text accessed by reviewer',
    );

    return user;
  }

  /**
   * Strips the raw declaration text from a user record so it can be safely
   * returned in list responses.
   */
  private redactDeclaration(user: User): User {
    return Object.assign(Object.create(Object.getPrototypeOf(user)), user, {
      accreditationDeclaration: null,
    }) as User;
  }

  /**
   * Get the accreditation status for a single user.
   */
  async getAccreditationStatus(userId: string): Promise<User> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');
    return user;
  }

  /**
   * Sends a reminder to approved users whose accreditation expires in 30 days.
   * Called once daily by the accreditation cron job.
   */
  async notifyAccreditationsExpiring(): Promise<number> {
    const reminderDay = new Date();
    reminderDay.setUTCHours(0, 0, 0, 0);
    reminderDay.setUTCDate(
      reminderDay.getUTCDate() + ACCREDITATION_EXPIRY_REMINDER_DAYS,
    );
    const reminderDayEnd = new Date(reminderDay);
    reminderDayEnd.setUTCDate(reminderDayEnd.getUTCDate() + 1);

    const users = await this.userRepo
      .createQueryBuilder('u')
      .where('u.accreditation_status = :status', { status: 'approved' })
      .andWhere('u.accreditation_expires_at >= :start', { start: reminderDay })
      .andWhere('u.accreditation_expires_at < :end', { end: reminderDayEnd })
      .getMany();

    let notifiedCount = 0;
    for (const user of users) {
      if (
        user.accreditationExpiresAt &&
        (await this.sendExpiryReminderEmail(user))
      ) {
        notifiedCount++;
      }
    }
    return notifiedCount;
  }

  /**
   * Expire accreditations that have passed their expiry date.
   * Called by the cron job.
   */
  async expireStaleAccreditations(): Promise<number> {
    const now = new Date();

    const expiredUsers = await this.userRepo
      .createQueryBuilder('u')
      .where('u.accreditation_status = :status', { status: 'approved' })
      .andWhere('u.accreditation_expires_at <= :now', { now })
      .getMany();

    if (expiredUsers.length === 0) return 0;

    for (const user of expiredUsers) {
      user.accreditationStatus = 'expired';
      user.accreditationTier = 'retail'; // downgrade to retail on expiry
    }

    await this.userRepo.save(expiredUsers);
    for (const user of expiredUsers) {
      await this.sendExpiryEmail(user);
    }
    return expiredUsers.length;
  }

  private async sendRejectionEmail(user: User): Promise<void> {
    const reason =
      user.accreditationRejectionReason ?? 'No specific reason was provided.';
    const reapplyUrl = this.buildReapplyUrl();
    const subject = 'Your accreditation application was not approved';
    const text =
      `Hello,\n\n` +
      `Your Agri-Fi accreditation application was not approved.\n\n` +
      `Reason: ${reason}\n\n` +
      `You may re-apply with corrected documentation here:\n${reapplyUrl}\n\n` +
      `The Agri-Fi Compliance Team`;
    const html =
      `<p>Hello,</p>` +
      `<p>Your Agri-Fi accreditation application was not approved.</p>` +
      `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` +
      `<p>You may <a href="${escapeHtml(reapplyUrl)}">re-apply with corrected documentation</a>.</p>` +
      `<p>The Agri-Fi Compliance Team</p>`;

    await this.trySendEmail(user, subject, text, html, 'rejection');
  }

  private async sendExpiryReminderEmail(user: User): Promise<boolean> {
    const expiresAt = user.accreditationExpiresAt;
    if (!expiresAt) return false;
    const formattedExpiry = expiresAt.toISOString().slice(0, 10);
    const reapplyUrl = this.buildReapplyUrl();
    const subject = 'Your Agri-Fi accreditation expires in 30 days';
    const text =
      `Hello,\n\n` +
      `Your Agri-Fi accreditation expires on ${formattedExpiry}, in 30 days. ` +
      `Please re-apply with updated documentation before it expires:\n${reapplyUrl}\n\n` +
      `The Agri-Fi Compliance Team`;
    const html =
      `<p>Hello,</p>` +
      `<p>Your Agri-Fi accreditation expires on <strong>${formattedExpiry}</strong>, in 30 days.</p>` +
      `<p>Please <a href="${escapeHtml(reapplyUrl)}">re-apply with updated documentation</a> before it expires.</p>` +
      `<p>The Agri-Fi Compliance Team</p>`;

    return this.trySendEmail(user, subject, text, html, 'expiry reminder');
  }

  private async sendExpiryEmail(user: User): Promise<void> {
    const reapplyUrl = this.buildReapplyUrl();
    const subject = 'Your Agri-Fi accreditation has expired';
    const text =
      `Hello,\n\n` +
      `Your Agri-Fi accreditation has expired and your account has been downgraded to the retail tier. ` +
      `You may re-apply with updated documentation here:\n${reapplyUrl}\n\n` +
      `The Agri-Fi Compliance Team`;
    const html =
      `<p>Hello,</p>` +
      `<p>Your Agri-Fi accreditation has expired and your account has been downgraded to the retail tier.</p>` +
      `<p>You may <a href="${escapeHtml(reapplyUrl)}">re-apply with updated documentation</a>.</p>` +
      `<p>The Agri-Fi Compliance Team</p>`;

    await this.trySendEmail(user, subject, text, html, 'expiry');
  }

  private buildReapplyUrl(): string {
    const baseUrl = this.configService
      .get<string>('FRONTEND_URL', 'https://app.agri-fi.com')
      .replace(/\/+$/, '');
    return `${baseUrl}/accreditation/apply`;
  }

  private async trySendEmail(
    user: User,
    subject: string,
    text: string,
    html: string,
    notification: string,
  ): Promise<boolean> {
    try {
      await this.notificationsService.sendEmail(
        user.email,
        subject,
        text,
        html,
      );
      return true;
    } catch (error) {
      this.logger.error(
        {
          userId: user.id,
          notification,
          error: error instanceof Error ? error.message : String(error),
        },
        `Failed to send accreditation ${notification} email`,
      );
      return false;
    }
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
