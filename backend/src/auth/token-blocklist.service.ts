import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisConfig } from '../config/redis.config';
import { RedisClientType } from 'redis';
import { PinoLogger } from 'nestjs-pino';

/**
 * Redis pub/sub channel used to broadcast JWT revocation events so that
 * long-lived connections (e.g. WebSocket gateways) can drop affected
 * sessions immediately instead of waiting for the next periodic check.
 */
export const TOKEN_REVOCATION_CHANNEL = 'blocklist:jwt:revoked';

export interface TokenRevocationEvent {
  token: string;
  revokedAt: number;
}

export type TokenRevocationListener = (event: TokenRevocationEvent) => void;

/**
 * Low-level Redis-backed primitives for JWT blocklisting and refresh-token
 * rotation tracking.
 *
 * This service is an internal dependency of `TokenService` (see
 * `token.service.ts`) and is exported from `TokenModule` so that both
 * `AuthModule` and `UsersModule` can consume token primitives without
 * importing each other. It must not depend on `AuthService` or
 * `UsersService`.
 */
@Injectable()
export class TokenBlocklistService implements OnModuleInit, OnModuleDestroy {
  private redisClient: RedisClientType | null = null;
  private subscriberClient: RedisClientType | null = null;
  private readonly revocationListeners = new Set<TokenRevocationListener>();

  constructor(
    private readonly redisConfig: RedisConfig,
    private readonly logger: PinoLogger,
  ) {
    (this.logger as any).setContext(TokenBlocklistService.name);
  }

  async onModuleInit(): Promise<void> {
    this.redisClient = await this.redisConfig.createClient();
    if (this.redisClient && !this.redisClient.isOpen) {
      try {
        await this.redisClient.connect();
      } catch (err: any) {
        this.logger.warn(
          { error: err.message },
          'Failed to connect Redis client for JWT blocklist',
        );
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.revocationListeners.clear();
    if (this.subscriberClient?.isOpen) {
      try {
        await this.subscriberClient.unsubscribe(TOKEN_REVOCATION_CHANNEL);
      } catch {
        // ignore unsubscribe errors during shutdown
      }
      await this.subscriberClient.quit();
    }
    this.subscriberClient = null;
    if (this.redisClient?.isOpen) {
      await this.redisClient.quit();
    }
  }

  /**
   * Subscribes to JWT revocation events. The listener is invoked whenever a
   * token is blocklisted (on this instance or any other instance sharing the
   * same Redis). Returns an unsubscribe function.
   */
  async subscribeToRevocations(
    listener: TokenRevocationListener,
  ): Promise<() => void> {
    this.revocationListeners.add(listener);
    await this.ensureSubscriber();

    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private async ensureSubscriber(): Promise<void> {
    if (this.subscriberClient?.isOpen) return;

    try {
      if (!this.subscriberClient) {
        this.subscriberClient = await this.redisConfig.createClient();
      }
      if (!this.subscriberClient) return;
      if (!this.subscriberClient.isOpen) {
        await this.subscriberClient.connect();
      }
      await this.subscriberClient.subscribe(
        TOKEN_REVOCATION_CHANNEL,
        (message: string) => {
          this.handleRevocationMessage(message);
        },
      );
    } catch (err: any) {
      this.logger.warn(
        { error: err.message },
        'Failed to subscribe to JWT revocation channel',
      );
    }
  }

  private handleRevocationMessage(message: string): void {
    let event: TokenRevocationEvent;
    try {
      const parsed = JSON.parse(message);
      if (!parsed || typeof parsed.token !== 'string') return;
      event = {
        token: parsed.token,
        revokedAt: typeof parsed.revokedAt === 'number' ? parsed.revokedAt : Date.now(),
      };
    } catch {
      return;
    }

    for (const listener of this.revocationListeners) {
      try {
        listener(event);
      } catch (err: any) {
        this.logger.warn(
          { error: err.message },
          'JWT revocation listener threw an error',
        );
      }
    }
  }

  private async publishRevocation(token: string): Promise<void> {
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return;

    try {
      const event: TokenRevocationEvent = { token, revokedAt: Date.now() };
      await this.redisClient.publish(
        TOKEN_REVOCATION_CHANNEL,
        JSON.stringify(event),
      );
    } catch (err: any) {
      this.logger.warn(
        { error: err.message },
        'Failed to publish JWT revocation event',
      );
    }
  }

  private async ensureConnected(): Promise<boolean> {
    if (!this.redisClient) return false;
    if (!this.redisClient.isOpen) {
      try {
        await this.redisClient.connect();
      } catch (err: any) {
        this.logger.warn(
          { error: err.message },
          'Failed to reconnect Redis for JWT blocklist',
        );
        return false;
      }
    }
    return true;
  }

  /**
   * Adds an active JWT access token to the Redis blocklist for the given TTL.
   * Key format: blocklist:jwt:<token>
   */
  async blocklistToken(token: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return;

    try {
      const key = `blocklist:jwt:${token}`;
      await this.redisClient.setEx(key, Math.ceil(ttlSeconds), 'revoked');
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to blocklist JWT token in Redis',
      );
      return;
    }

    await this.publishRevocation(token);
  }

  /**
   * Checks if a JWT token has been blocklisted in Redis.
   */
  async isBlocklisted(token: string): Promise<boolean> {
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return false;

    try {
      const key = `blocklist:jwt:${token}`;
      const val = await this.redisClient.get(key);
      return val === 'revoked';
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to check JWT token blocklist in Redis',
      );
      return false;
    }
  }

  /**
   * Marks a rotated-out refresh token jti as used, for the given TTL
   * (normally the token's own remaining lifetime). A repeat sighting of
   * the same jti means the refresh token was replayed after rotation.
   * Key format: blocklist:refresh:jti:<jti>
   */
  async markRefreshTokenRotated(
    jti: string,
    ttlSeconds: number,
  ): Promise<void> {
    if (ttlSeconds <= 0) return;
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return;

    try {
      const key = `blocklist:refresh:jti:${jti}`;
      await this.redisClient.setEx(key, Math.ceil(ttlSeconds), 'rotated');
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to record rotated refresh token jti in Redis',
      );
    }
  }

  /**
   * Checks whether a refresh token jti has already been rotated out (used).
   */
  async isRefreshTokenRotated(jti: string): Promise<boolean> {
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return false;

    try {
      const key = `blocklist:refresh:jti:${jti}`;
      const val = await this.redisClient.get(key);
      return val === 'rotated';
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to check rotated refresh token jti in Redis',
      );
      return false;
    }
  }

  /**
   * Revokes an entire refresh token family (rotation chain) for the given
   * TTL. Used when reuse of an already-rotated token is detected, so every
   * outstanding token descended from that family stops working.
   * Key format: blocklist:refresh:family:<familyId>
   */
  async revokeTokenFamily(familyId: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return;

    try {
      const key = `blocklist:refresh:family:${familyId}`;
      await this.redisClient.setEx(key, Math.ceil(ttlSeconds), 'revoked');
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to revoke refresh token family in Redis',
      );
    }
  }

  /**
   * Checks whether a refresh token family has been revoked.
   */
  async isTokenFamilyRevoked(familyId: string): Promise<boolean> {
    const connected = await this.ensureConnected();
    if (!connected || !this.redisClient) return false;

    try {
      const key = `blocklist:refresh:family:${familyId}`;
      const val = await this.redisClient.get(key);
      return val === 'revoked';
    } catch (err: any) {
      this.logger.error(
        { error: err.message },
        'Failed to check refresh token family revocation in Redis',
      );
      return false;
    }
  }
}
