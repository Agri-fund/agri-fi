import type { Cache } from 'cache-manager';

export type MarketplaceCacheEvent = 'hit' | 'miss' | 'coalesced';

export const DEALS_CACHE_TTL_MS = 30_000;
const TTL_JITTER_RATIO = 0.2;
const DEFAULT_COALESCE_WAIT_TIMEOUT_MS = 5_000;
const COALESCE_TIMEOUT = {};

export function marketplaceCacheTtl(
  baseTtlMs: number,
  random = Math.random,
): number {
  const jitter = 1 - TTL_JITTER_RATIO + random() * TTL_JITTER_RATIO * 2;
  return Math.max(1, Math.round(baseTtlMs * jitter));
}

export class MarketplaceResponseCache {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly cache: Pick<Cache, 'get' | 'set'>,
    private readonly recordEvent: (event: MarketplaceCacheEvent) => void,
    private readonly onCacheError: (error: unknown) => void,
    private readonly ttlMs: number,
    private readonly coalesceWaitTimeoutMs = DEFAULT_COALESCE_WAIT_TIMEOUT_MS,
  ) {}

  async getOrLoad<T>(key: string, load: () => Promise<T>): Promise<T> {
    try {
      const cached = await this.cache.get<T>(key);
      if (cached !== undefined) {
        this.recordEvent('hit');
        return cached;
      }
    } catch (error) {
      this.onCacheError(error);
    }

    const active = this.inFlight.get(key);
    if (active) {
      this.recordEvent('coalesced');
      let timeout: NodeJS.Timeout;
      try {
        const result = await Promise.race([
          active,
          new Promise<typeof COALESCE_TIMEOUT>((resolve) => {
            timeout = setTimeout(
              () => resolve(COALESCE_TIMEOUT),
              this.coalesceWaitTimeoutMs,
            );
            timeout.unref?.();
          }),
        ]);
        if (result !== COALESCE_TIMEOUT) {
          return result as T;
        }
      } finally {
        clearTimeout(timeout);
      }

      const replacement = this.inFlight.get(key);
      if (replacement && replacement !== active) {
        return replacement as Promise<T>;
      }

      this.recordEvent('miss');
      return this.startFlight(key, load);
    }

    this.recordEvent('miss');
    return this.startFlight(key, load);
  }

  private startFlight<T>(key: string, load: () => Promise<T>): Promise<T> {
    const request = this.loadAndCache(key, load).finally(() => {
      if (this.inFlight.get(key) === request) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, request);
    return request;
  }

  private async loadAndCache<T>(
    key: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const value = await load();
    try {
      await this.cache.set(key, value, marketplaceCacheTtl(this.ttlMs));
    } catch (error) {
      this.onCacheError(error);
    }
    return value;
  }
}
