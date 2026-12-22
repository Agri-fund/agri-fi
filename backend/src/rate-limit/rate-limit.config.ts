import { ConfigService } from '@nestjs/config';
import { ThrottlerModuleOptions, ThrottlerOptions } from '@nestjs/throttler';

/**
 * Buckets that gate credential and identity changes. Each carries two limits:
 * one for a caller presenting a verifiable JWT, and a stricter one for an
 * anonymous caller keyed by IP.
 */
export const SENSITIVE_BUCKETS = ['login', 'kyc', 'password', 'mfa'] as const;

export type SensitiveBucket = (typeof SENSITIVE_BUCKETS)[number];

export interface RateLimitTier {
  authenticated: number;
  anonymous: number;
}

export const USER_ROLES = ['farmer', 'trader', 'investor', 'admin'] as const;

export type UserRole = (typeof USER_ROLES)[number];

export interface RoleRateLimit {
  /** Sustained requests allowed per minute for this role. */
  limit: number;
  /** Maximum burst the token bucket may accumulate for this role. */
  burst: number;
}

export interface EndpointOverride {
  /** Requests per minute allowed for this endpoint. */
  limit: number;
  /** Optional burst capacity; defaults to the role's burst when omitted. */
  burst?: number;
  /** Optional TTL override in milliseconds; defaults to the global TTL. */
  ttlMs?: number;
}

export interface RateLimitSettings {
  defaultTtlMs: number;
  sensitiveTtlMs: number;
  globalLimit: number;
  tiers: Record<SensitiveBucket, RateLimitTier>;
  roleLimits: Record<UserRole, RoleRateLimit>;
  /** Keyed by normalized endpoint path, e.g. `/auth/login`. */
  endpointOverrides: Record<string, EndpointOverride>;
}

export interface EffectiveRateLimit {
  limit: number;
  burst: number;
  ttlMs: number;
  /** True when an endpoint override supplied the limit. */
  overridden: boolean;
}

/** Buckets that stay IP-only; their numbers match the pre-#790 defaults. */
const NON_SENSITIVE_TTL_MS = 60_000;
const MARKETPLACE_LIMIT = 60;
const PUBLIC_MARKET_LIMIT = 120;

const DEFAULT_TIERS: Record<SensitiveBucket, RateLimitTier> = {
  login: { authenticated: 10, anonymous: 5 },
  kyc: { authenticated: 5, anonymous: 3 },
  password: { authenticated: 10, anonymous: 3 },
  mfa: { authenticated: 5, anonymous: 3 },
};

/** Role tiers expressed as requests per minute, with burst capacity. */
const DEFAULT_ROLE_LIMITS: Record<UserRole, RoleRateLimit> = {
  farmer: { limit: 100, burst: 120 },
  trader: { limit: 200, burst: 250 },
  investor: { limit: 500, burst: 600 },
  admin: { limit: 1000, burst: 1200 },
};

/** Endpoint overrides that are stricter than any role tier. */
const DEFAULT_ENDPOINT_OVERRIDES: Record<string, EndpointOverride> = {
  '/auth/login': { limit: 10, burst: 15 },
  '/auth/register': { limit: 5, burst: 10 },
  '/auth/password/reset': { limit: 5, burst: 10 },
  '/auth/mfa/verify': { limit: 5, burst: 10 },
  '/kyc/submit': { limit: 5, burst: 10 },
};

/** Normalizes a path so `/auth/login/` and `/auth/login` share an override. */
export function normalizeEndpoint(path: string): string {
  const trimmed = path.split('?')[0].trim();
  if (!trimmed) {
    return '/';
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, '') : withLeading;
}

function roleFromEnv(
  config: ConfigService,
  role: UserRole,
): RoleRateLimit {
  const key = role.toUpperCase();
  const limit = positiveInt(
    config.get(`RATE_LIMIT_ROLE_${key}_LIMIT`),
    DEFAULT_ROLE_LIMITS[role].limit,
  );
  const burst = positiveInt(
    config.get(`RATE_LIMIT_ROLE_${key}_BURST`),
    DEFAULT_ROLE_LIMITS[role].burst,
  );
  // A burst below the sustained limit would throttle legitimate traffic.
  return { limit, burst: Math.max(burst, limit) };
}

/**
 * Reads endpoint overrides from `RATE_LIMIT_ENDPOINT_OVERRIDES`, a JSON object
 * mapping path to a limit or `{ limit, burst?, ttlMs? }`. Malformed entries are
 * ignored so a bad environment value cannot disable throttling.
 */
function endpointOverridesFromEnv(
  config: ConfigService,
): Record<string, EndpointOverride> {
  const overrides: Record<string, EndpointOverride> = {
    ...DEFAULT_ENDPOINT_OVERRIDES,
  };
  const raw = config.get('RATE_LIMIT_ENDPOINT_OVERRIDES');
  if (typeof raw !== 'string' || raw.trim() === '') {
    return overrides;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return overrides;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return overrides;
  }
  for (const [path, value] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const key = normalizeEndpoint(path);
    if (typeof value === 'number' || typeof value === 'string') {
      const limit = positiveInt(value, 0);
      if (limit > 0) {
        overrides[key] = { limit, burst: limit };
      }
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const entry = value as Record<string, unknown>;
      const limit = positiveInt(entry.limit, 0);
      if (limit <= 0) {
        continue;
      }
      const burst = positiveInt(entry.burst, limit);
      const ttlMs = positiveInt(entry.ttlMs, 0);
      overrides[key] = {
        limit,
        burst: Math.max(burst, limit),
        ...(ttlMs > 0 ? { ttlMs } : {}),
      };
    }
  }
  return overrides;
}

/**
 * Environment values arrive as strings and a non-positive or fractional limit
 * would silently disable throttling (`totalHits > NaN` is always false), so
 * anything that is not a positive integer falls back to the documented default.
 */
export function positiveInt(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'string' ? Number(value.trim()) : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function tierFromEnv(
  config: ConfigService,
  bucket: SensitiveBucket,
): RateLimitTier {
  const key = bucket.toUpperCase();
  const authenticated = positiveInt(
    config.get(`RATE_LIMIT_${key}_AUTH`),
    DEFAULT_TIERS[bucket].authenticated,
  );
  const anonymous = positiveInt(
    config.get(`RATE_LIMIT_${key}_ANON`),
    DEFAULT_TIERS[bucket].anonymous,
  );
  return {
    authenticated,
    // A misconfigured environment must not end up treating anonymous callers
    // more generously than identified ones.
    anonymous: Math.min(anonymous, authenticated),
  };
}

export function readRateLimitSettings(
  config: ConfigService,
): RateLimitSettings {
  return {
    defaultTtlMs: positiveInt(config.get('RATE_LIMIT_TTL'), 60_000),
    sensitiveTtlMs: positiveInt(config.get('RATE_LIMIT_SENSITIVE_TTL'), 60_000),
    globalLimit: positiveInt(config.get('RATE_LIMIT_GLOBAL'), 100),
    tiers: {
      login: tierFromEnv(config, 'login'),
      kyc: tierFromEnv(config, 'kyc'),
      password: tierFromEnv(config, 'password'),
      mfa: tierFromEnv(config, 'mfa'),
    },
    roleLimits: {
      farmer: roleFromEnv(config, 'farmer'),
      trader: roleFromEnv(config, 'trader'),
      investor: roleFromEnv(config, 'investor'),
      admin: roleFromEnv(config, 'admin'),
    },
    endpointOverrides: endpointOverridesFromEnv(config),
  };
}

/**
 * Resolves the effective limit for a caller role hitting a given endpoint.
 * Endpoint overrides win over role tiers; an unknown role falls back to the
 * most restrictive role tier so unauthenticated callers are never over-served.
 */
export function resolveEffectiveLimit(
  settings: RateLimitSettings,
  role: UserRole | string | undefined,
  endpoint: string,
): EffectiveRateLimit {
  const normalizedRole = USER_ROLES.includes(role as UserRole)
    ? (role as UserRole)
    : 'farmer';
  const roleLimit = settings.roleLimits[normalizedRole];
  const override = settings.endpointOverrides[normalizeEndpoint(endpoint)];
  if (override) {
    return {
      limit: override.limit,
      burst: override.burst ?? Math.max(override.limit, roleLimit.burst),
      ttlMs: override.ttlMs ?? settings.defaultTtlMs,
      overridden: true,
    };
  }
  return {
    limit: roleLimit.limit,
    burst: roleLimit.burst,
    ttlMs: settings.defaultTtlMs,
    overridden: false,
  };
}

/**
 * Registered limits are the authenticated tier; `UserThrottlerGuard` lowers the
 * limit to the anonymous tier when the caller has no verifiable token.
 */
export function buildThrottlerOptions(
  settings: RateLimitSettings,
): ThrottlerModuleOptions {
  const throttlers: ThrottlerOptions[] = [
    {
      name: 'default',
      ttl: settings.defaultTtlMs,
      limit: settings.globalLimit,
    },
    ...SENSITIVE_BUCKETS.map<ThrottlerOptions>((name) => ({
      name,
      ttl: settings.sensitiveTtlMs,
      limit: settings.tiers[name].authenticated,
    })),
    {
      name: 'marketplace',
      ttl: NON_SENSITIVE_TTL_MS,
      limit: MARKETPLACE_LIMIT,
    },
    {
      name: 'public-market',
      ttl: NON_SENSITIVE_TTL_MS,
      limit: PUBLIC_MARKET_LIMIT,
    },
  ];
  return throttlers;
}
