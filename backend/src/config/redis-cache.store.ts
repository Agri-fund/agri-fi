/**
 * cache-manager v5 Redis store adapter (#743)
 *
 * cache-manager v5 removed the legacy string-based store lookup (e.g.
 * `store: 'redis'`) and requires a store factory object that exposes a
 * `create()` method returning an object that matches the `Store` interface:
 *   { get, set, del, reset, mset, mget, mdel, keys, ttl }
 *
 * This module builds that factory on top of the `redis` v5 client that is
 * already a project dependency, so no additional npm package is needed.
 *
 * Usage in CacheModule.registerAsync:
 *   store: redisCacheStore,
 *   redisUrl: process.env.REDIS_URL,
 *   ttl: 30_000, // default TTL in milliseconds
 */

import { createClient, RedisClientType } from 'redis';

export interface RedisCacheStoreConfig {
  redisUrl?: string;
  ttl?: number; // default TTL in milliseconds
}

/**
 * Thin Store wrapper around a connected Redis client.
 */
class RedisCacheStore {
  private readonly defaultTtlMs: number;

  constructor(
    private readonly client: RedisClientType,
    config: RedisCacheStoreConfig,
  ) {
    this.defaultTtlMs = config.ttl ?? 30_000;
  }

  /** Convert milliseconds to seconds for Redis EX option. */
  private msToSec(ms: number): number {
    return Math.max(1, Math.ceil(ms / 1000));
  }

  async get<T>(key: string): Promise<T | undefined> {
    const raw = await this.client.get(key);
    if (raw === null || raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const serialized = JSON.stringify(value);
    const ttlSec = this.msToSec(ttl ?? this.defaultTtlMs);
    await this.client.set(key, serialized, { EX: ttlSec });
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async reset(): Promise<void> {
    await this.client.flushDb();
  }

  async keys(pattern?: string): Promise<string[]> {
    return this.client.keys(pattern ?? '*');
  }

  async ttl(key: string): Promise<number> {
    // Redis returns seconds; convert to milliseconds to match cache-manager v5
    const sec = await this.client.ttl(key);
    return sec * 1000;
  }

  async mset(pairs: Array<[string, unknown]>, ttl?: number): Promise<void> {
    const ttlSec = this.msToSec(ttl ?? this.defaultTtlMs);
    await Promise.all(
      pairs.map(([key, value]) =>
        this.client.set(key, JSON.stringify(value), { EX: ttlSec }),
      ),
    );
  }

  async mget(...keys: string[]): Promise<Array<unknown>> {
    const values = await this.client.mGet(keys);
    return values.map((v) => {
      if (v === null || v === undefined) return undefined;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    });
  }

  async mdel(...keys: string[]): Promise<void> {
    if (keys.length > 0) {
      await this.client.del(keys);
    }
  }
}

/**
 * cache-manager v5 store factory.
 *
 * CacheModule.registerAsync passes the module config as the argument to
 * `store.create()`.  We connect the Redis client here so the connection is
 * established once at module init time.
 */
export const redisCacheStore = {
  async create(config: RedisCacheStoreConfig): Promise<RedisCacheStore> {
    const url = config.redisUrl ?? process.env.REDIS_URL ?? '';
    const client = createClient({ url }) as RedisClientType;

    client.on('error', (err: Error) => {
      // Log but don't crash — the app should degrade gracefully if Redis is
      // temporarily unavailable; requests will hit the database instead.
      console.error('[RedisCacheStore] Redis client error:', err.message);
    });

    await client.connect();
    return new RedisCacheStore(client, config);
  },
};

/**
 * Token-bucket rate limiting storage backed by Redis (#1133).
 *
 * State is kept in a single Redis hash per bucket key and mutated by a Lua
 * script so that refill + consume happen atomically. This makes the limiter
 * safe across multiple application instances (horizontal scaling) without
 * relying on in-process memory.
 *
 * Bucket layout (hash fields):
 *   tokens     - current token count (float)
 *   updated_at - last refill timestamp in milliseconds (float)
 *
 * The key always carries a TTL (default 60s) so idle buckets are evicted.
 */

export interface TokenBucketConfig {
  /** Maximum tokens the bucket can hold (burst capacity). */
  capacity: number;
  /** Tokens replenished per second. */
  refillRatePerSecond: number;
  /** TTL applied to the Redis key, in seconds. Defaults to 60. */
  ttlSeconds?: number;
}

export interface TokenBucketResult {
  /** Whether the request was allowed. */
  allowed: boolean;
  /** Tokens remaining after this request (never negative). */
  remaining: number;
  /** Bucket capacity (the effective limit). */
  limit: number;
  /** Unix epoch milliseconds when the bucket will be full again. */
  resetAt: number;
  /** Seconds until the next token is available (0 when allowed). */
  retryAfterSeconds: number;
}

/**
 * Lua script implementing an atomic token bucket.
 *
 * KEYS[1] = bucket key
 * ARGV[1] = capacity
 * ARGV[2] = refill rate per second
 * ARGV[3] = current time in milliseconds
 * ARGV[4] = TTL in seconds
 * ARGV[5] = tokens to consume (usually 1)
 *
 * Returns: { allowed (0|1), remaining, resetAtMs, retryAfterSeconds }
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillRate = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local ttlSec = tonumber(ARGV[4])
local cost = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 'tokens', 'updated_at')
local tokens = tonumber(data[1])
local updatedAt = tonumber(data[2])

if tokens == nil or updatedAt == nil then
  tokens = capacity
  updatedAt = nowMs
else
  local elapsedSec = math.max(0, (nowMs - updatedAt) / 1000)
  tokens = math.min(capacity, tokens + elapsedSec * refillRate)
  updatedAt = nowMs
end

local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'updated_at', tostring(updatedAt))
redis.call('EXPIRE', key, ttlSec)

local retryAfter = 0
if allowed == 0 then
  local deficit = cost - tokens
  retryAfter = math.ceil(deficit / refillRate)
end

local msUntilFull = 0
if tokens < capacity then
  msUntilFull = math.ceil(((capacity - tokens) / refillRate) * 1000)
end

return { allowed, tostring(tokens), tostring(nowMs + msUntilFull), tostring(retryAfter) }
`;

export class RedisTokenBucketStore {
  private readonly ttlSeconds: number;

  constructor(
    private readonly client: RedisClientType,
    ttlSeconds = 60,
  ) {
    this.ttlSeconds = ttlSeconds;
  }

  /**
   * Atomically refill and consume tokens from the bucket identified by `key`.
   */
  async consume(
    key: string,
    config: TokenBucketConfig,
    cost = 1,
  ): Promise<TokenBucketResult> {
    const ttl = config.ttlSeconds ?? this.ttlSeconds;
    const nowMs = Date.now();

    const raw = (await this.client.eval(TOKEN_BUCKET_LUA, {
      keys: [key],
      arguments: [
        String(config.capacity),
        String(config.refillRatePerSecond),
        String(nowMs),
        String(ttl),
        String(cost),
      ],
    })) as Array<string | number>;

    const allowed = Number(raw[0]) === 1;
    const remaining = Math.max(0, Math.floor(Number(raw[1])));
    const resetAt = Number(raw[2]);
    const retryAfterSeconds = Math.max(0, Math.ceil(Number(raw[3])));

    return {
      allowed,
      remaining,
      limit: config.capacity,
      resetAt,
      retryAfterSeconds,
    };
  }

  /** Read the current token count without consuming (for diagnostics). */
  async peek(key: string): Promise<number | undefined> {
    const raw = await this.client.hGet(key, 'tokens');
    if (raw === null || raw === undefined) return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  /** Clear a single bucket (e.g. after an admin reset). */
  async reset(key: string): Promise<void> {
    await this.client.del(key);
  }
}

/**
 * Factory for the token-bucket store, reusing the same Redis client
 * configuration as the cache store so both share connection settings.
 */
export const redisTokenBucketStore = {
  async create(
    config: RedisCacheStoreConfig & { ttlSeconds?: number },
  ): Promise<RedisTokenBucketStore> {
    const url = config.redisUrl ?? process.env.REDIS_URL ?? '';
    const client = createClient({ url }) as RedisClientType;

    client.on('error', (err: Error) => {
      console.error('[RedisTokenBucketStore] Redis client error:', err.message);
    });

    await client.connect();
    return new RedisTokenBucketStore(client, config.ttlSeconds ?? 60);
  },
};
