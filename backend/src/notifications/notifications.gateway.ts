import { Logger, OnModuleDestroy, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { OptionalWsJwtGuard } from './ws-jwt.guard';
import { NotificationsService } from './notifications.service';
import { TokenBlocklistService } from '../auth/token-blocklist.service';
import { websocketCorsOptions } from '../common/websocket-cors';
/** Rooms that unauthenticated sockets are allowed to join. */
export const PUBLIC_ROOMS = ['deal_funding_progress'] as const;

/** Default interval for periodic JWT re-validation (5 minutes). */
export const DEFAULT_TOKEN_REVALIDATION_INTERVAL_MS = 5 * 60 * 1000;

@WebSocketGateway({
  cors: websocketCorsOptions,
  namespace: '/notifications',
})
@UseGuards(OptionalWsJwtGuard)
export class NotificationsGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationsGateway.name);

  @WebSocketServer()
  server: Server;

  private readonly connectionsByUser = new Map<string, number>();
  private readonly maxConnectionsPerUser = Number(process.env.WS_MAX_CONNECTIONS_PER_USER ?? 10);

  /** Authenticated sockets tracked for periodic token re-validation. */
  private readonly authenticatedSockets = new Map<
    string,
    { socket: Socket; token: string; userId: string }
  >();
  private revalidationTimer?: NodeJS.Timeout;
  private readonly revalidationIntervalMs = Number(
    process.env.WS_TOKEN_REVALIDATION_INTERVAL_MS ?? DEFAULT_TOKEN_REVALIDATION_INTERVAL_MS,
  );
  private revocationUnsubscribe?: () => Promise<void> | void;

  private getUserId(client: Socket): string | undefined {
    const user = (client as any).data?.user ?? (client as any).user;
    const userId = user?.id ?? user?.sub;
    return userId ? String(userId) : undefined;
  }

  constructor(
    private readonly jwtService: JwtService,
    private readonly wsJwtGuard: OptionalWsJwtGuard,
    private readonly notificationsService: NotificationsService,
    private readonly tokenBlocklistService?: TokenBlocklistService,
  ) {}

  afterInit(server: Server): void {
    server.use((socket, next) => {
      const client = socket as Socket;
      const token = this.wsJwtGuard.extractToken(client);

      if (!token) {
        // Anonymous visitor: allow the connection but mark it unauthenticated.
        this.wsJwtGuard.markAnonymous(client);
        return next();
      }

      try {
        this.wsJwtGuard.verifyAndStore(client, token);
        next();
      } catch {
        // Invalid/expired token: fall back to anonymous instead of disconnecting.
        this.wsJwtGuard.markAnonymous(client);
        next();
      }
    });

    this.startRevalidationTimer();
    this.subscribeToRevocations();
  }

  onModuleDestroy(): void {
    if (this.revalidationTimer) {
      clearInterval(this.revalidationTimer);
      this.revalidationTimer = undefined;
    }
    if (this.revocationUnsubscribe) {
      void this.revocationUnsubscribe();
      this.revocationUnsubscribe = undefined;
    }
    this.authenticatedSockets.clear();
  }

  private startRevalidationTimer(): void {
    if (!this.tokenBlocklistService || !Number.isFinite(this.revalidationIntervalMs) || this.revalidationIntervalMs <= 0) {
      return;
    }
    if (this.revalidationTimer) return;
    this.revalidationTimer = setInterval(() => {
      void this.revalidateAllSockets();
    }, this.revalidationIntervalMs);
    // Do not keep the process alive solely for this timer.
    this.revalidationTimer.unref?.();
  }

  /**
   * Subscribe to token revocation events (if the blocklist service exposes a
   * pub/sub hook) so affected sockets are disconnected immediately.
   */
  private subscribeToRevocations(): void {
    const service = this.tokenBlocklistService as any;
    if (!service || typeof service.onRevocation !== 'function') return;
    try {
      const unsubscribe = service.onRevocation((event: { token?: string; userId?: string }) => {
        this.handleRevocationEvent(event);
      });
      if (typeof unsubscribe === 'function') {
        this.revocationUnsubscribe = unsubscribe;
      }
    } catch (error) {
      this.logger.warn(`Failed to subscribe to token revocation events: ${(error as Error).message}`);
    }
  }

  private handleRevocationEvent(event: { token?: string; userId?: string } | undefined): void {
    if (!event) return;
    for (const [socketId, entry] of this.authenticatedSockets) {
      const tokenMatches = event.token && entry.token === event.token;
      const userMatches = event.userId && entry.userId === String(event.userId);
      if (tokenMatches || userMatches) {
        this.expireSocket(entry.socket, socketId);
      }
    }
  }

  /** Re-validate every authenticated socket's token against the blocklist. */
  async revalidateAllSockets(): Promise<void> {
    if (!this.tokenBlocklistService) return;
    const entries = Array.from(this.authenticatedSockets.entries());
    await Promise.all(
      entries.map(async ([socketId, entry]) => {
        try {
          const blocked = await this.isTokenBlocked(entry.token);
          if (blocked) {
            this.expireSocket(entry.socket, socketId);
          }
        } catch (error) {
          this.logger.warn(
            `Token re-validation failed for socket ${socketId}: ${(error as Error).message}`,
          );
        }
      }),
    );
  }

  private async isTokenBlocked(token: string): Promise<boolean> {
    const service = this.tokenBlocklistService as any;
    if (!service) return false;
    if (typeof service.isBlocked === 'function') {
      return Boolean(await service.isBlocked(token));
    }
    if (typeof service.isTokenBlocked === 'function') {
      return Boolean(await service.isTokenBlocked(token));
    }
    if (typeof service.isBlacklisted === 'function') {
      return Boolean(await service.isBlacklisted(token));
    }
    return false;
  }

  private expireSocket(socket: Socket, socketId: string): void {
    this.authenticatedSockets.delete(socketId);
    try {
      socket.emit('auth_expired', { message: 'Session expired. Please re-authenticate.' });
    } catch {
      // Ignore emit failures on already-closed sockets.
    }
    try {
      socket.disconnect(true);
    } catch {
      // Ignore disconnect failures.
    }
    this.logger.debug(`Disconnected socket ${socketId} after token revocation`);
  }

  async handleConnection(client: Socket): Promise<void> {
    const userId = this.getUserId(client);
    if (userId) {
      const current = this.connectionsByUser.get(userId) ?? 0;
      if (current >= this.maxConnectionsPerUser) {
        client.emit('rate_limit_error', { message: 'Too many active notification connections' });
        client.disconnect(true);
        return;
      }
      this.connectionsByUser.set(userId, current + 1);
      const token = this.wsJwtGuard.extractToken(client);
      if (token) {
        this.authenticatedSockets.set(client.id, { socket: client, token, userId });
      }
      void client.join(`user:${userId}`);
      this.logger.debug(`Authenticated client connected: ${client.id}`);
      const unreadCount = await this.notificationsService.getUnreadCount(
        userId,
      );
      client.emit('handshake_response', { unreadCount });
      client.emit('unread_count', { count: unreadCount });
    } else {
      this.logger.debug(`Anonymous client connected: ${client.id}`);
      // Anonymous sockets only get public rooms.
      for (const room of PUBLIC_ROOMS) {
        client.join(room);
      }
      client.emit('handshake_response', { unreadCount: 0, anonymous: true });
    }
  }

  handleDisconnect(client: Socket): void {
    this.authenticatedSockets.delete(client.id);
    const userId = this.getUserId(client);
    if (userId) {
      const current = this.connectionsByUser.get(userId) ?? 1;
      if (current <= 1) this.connectionsByUser.delete(userId);
      else this.connectionsByUser.set(userId, current - 1);
    }
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  /**
   * Subscribe a socket to a room. Sensitive rooms require authentication;
   * anonymous sockets are rejected server-side.
   */
  @SubscribeMessage('subscribe')
  handleSubscribe(client: Socket, room: string): void {
    const isPublic = (PUBLIC_ROOMS as readonly string[]).includes(room);
    const userId = this.getUserId(client);

    if (!isPublic && !userId) {
      client.emit('auth_error', { message: 'Authentication required' });
      return;
    }

    if (room.startsWith('user:') && room !== `user:${userId}`) {
      client.emit('auth_error', { message: 'Cannot subscribe to another user room' });
      return;
    }

    client.join(room);
  }

  publishDealStatusChanged(payload: { dealId: string; status: string; title?: string; message?: string }) {
    this.server?.to(`deal:${payload.dealId}`).emit('deal.status_changed', payload);
    this.server?.to('deal_funding_progress').emit('deal.status_changed', payload);
  }

  publishMilestoneReached(payload: { dealId: string; milestone: string; title?: string; message?: string }) {
    this.server?.to(`deal:${payload.dealId}`).emit('milestone.reached', payload);
  }

  publishInvestmentConfirmed(payload: { userId: string; dealId: string; investmentId: string; title?: string; message?: string }) {
    this.server?.to(`user:${payload.userId}`).emit('investment.confirmed', payload);
  }

  publishEscrowReleased(payload: { userId: string; dealId: string; amountUsd?: number; title?: string; message?: string }) {
    this.server?.to(`user:${payload.userId}`).emit('escrow.released', payload);
  }
}
