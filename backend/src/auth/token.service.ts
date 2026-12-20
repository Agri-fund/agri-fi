import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { User } from './entities/user.entity';
import { JwtPayload } from './jwt.strategy';
import { TokenBlocklistService } from './token-blocklist.service';

const DEFAULT_REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Issues JWT token pairs and coordinates refresh-token rotation primitives.
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly tokenBlocklistService: TokenBlocklistService,
  ) {}

  issueTokenPair(
    user: User,
    familyId: string = randomUUID(),
    sessionStartedAt: number = Math.floor(Date.now() / 1000),
    sessionLifetimeSeconds?: number,
  ): { accessToken: string; refreshToken: string } {
    const accessExpiresIn = this.configService.get<string>(
      'JWT_EXPIRES_IN',
      '7d',
    );
    const refreshExpiresIn = this.configService.get<string>(
      'JWT_REFRESH_EXPIRES_IN',
      '7d',
    );

    const basePayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    };

    const accessToken = this.jwtService.sign(
      { ...basePayload, typ: 'access' },
      { expiresIn: accessExpiresIn },
    );

    const refreshPayload: JwtPayload = {
      ...basePayload,
      typ: 'refresh',
      jti: randomUUID(),
      familyId,
      sessionStartedAt,
      ...(sessionLifetimeSeconds !== undefined
        ? { sessionLifetimeSeconds }
        : {}),
    };

    const refreshToken = this.jwtService.sign(refreshPayload, {
      expiresIn: refreshExpiresIn,
    });

    return { accessToken, refreshToken };
  }

  async markRefreshTokenRotated(payload: JwtPayload): Promise<void> {
    if (!payload.jti) return;
    const now = Math.floor(Date.now() / 1000);
    const ttlSeconds = (payload.exp ?? now + DEFAULT_REFRESH_TTL_SECONDS) - now;
    await this.tokenBlocklistService.markRefreshTokenRotated(
      payload.jti,
      ttlSeconds,
    );
  }

  async revokeTokenFamily(
    familyId: string,
    ttlSeconds: number = DEFAULT_REFRESH_TTL_SECONDS,
  ): Promise<void> {
    await this.tokenBlocklistService.revokeTokenFamily(familyId, ttlSeconds);
  }

  async blocklistToken(token: string): Promise<void> {
    const decoded = this.jwtService.decode(token) as
      | { exp?: number }
      | string
      | null;
    const exp =
      typeof decoded === 'object' && decoded ? decoded.exp : undefined;
    if (!exp) return;
    const ttlSeconds = exp - Math.floor(Date.now() / 1000);
    await this.tokenBlocklistService.blocklistToken(token, ttlSeconds);
  }
}
