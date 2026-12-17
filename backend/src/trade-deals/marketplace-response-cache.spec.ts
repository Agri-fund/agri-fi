import type { Cache } from 'cache-manager';
import {
  DEALS_CACHE_TTL_MS,
  MarketplaceResponseCache,
  marketplaceCacheTtl,
  MarketplaceCacheEvent,
} from './marketplace-response-cache';

describe('MarketplaceResponseCache', () => {
  const cacheMock = () => ({
    get: jest.fn(),
    set: jest.fn().mockResolvedValue(undefined),
  });

  it('coalesces a burst of identical cold requests to one database load', async () => {
    const cache = cacheMock();
    cache.get.mockResolvedValue(undefined);
    const events: MarketplaceCacheEvent[] = [];
    const responseCache = new MarketplaceResponseCache(
      cache as unknown as Pick<Cache, 'get' | 'set'>,
      (event) => events.push(event),
      jest.fn(),
      DEALS_CACHE_TTL_MS,
    );
    let databaseCalls = 0;
    let resolveLoad!: (value: { data: string[] }) => void;
    const load = jest.fn(
      () =>
        new Promise<{ data: string[] }>((resolve) => {
          databaseCalls += 1;
          resolveLoad = resolve;
        }),
    );

    const requests = Array.from({ length: 250 }, () =>
      responseCache.getOrLoad('/market?page=1', load),
    );
    await Promise.resolve();
    resolveLoad({ data: ['deal'] });

    const responses = await Promise.all(requests);
    expect(databaseCalls).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(responses).toHaveLength(250);
    expect(events.filter((event) => event === 'miss')).toHaveLength(1);
    expect(events.filter((event) => event === 'coalesced')).toHaveLength(249);
    expect(cache.set).toHaveBeenCalledWith(
      '/market?page=1',
      { data: ['deal'] },
      expect.any(Number),
    );
  });

  it('reports cache hits and falls back to the loader when cache access fails', async () => {
    const cache = cacheMock();
    const events: MarketplaceCacheEvent[] = [];
    const cacheErrors: unknown[] = [];
    const responseCache = new MarketplaceResponseCache(
      cache as unknown as Pick<Cache, 'get' | 'set'>,
      (event) => events.push(event),
      (error) => cacheErrors.push(error),
      DEALS_CACHE_TTL_MS,
    );
    cache.get.mockResolvedValue({ value: 1 });

    await expect(
      responseCache.getOrLoad('/hit', async () => ({ value: 2 })),
    ).resolves.toEqual({ value: 1 });
    expect(events).toEqual(['hit']);

    cache.get.mockRejectedValueOnce(new Error('redis unavailable'));
    cache.set.mockRejectedValueOnce(new Error('redis unavailable'));
    await expect(
      responseCache.getOrLoad('/fallback', async () => ({ value: 3 })),
    ).resolves.toEqual({ value: 3 });
    expect(cacheErrors).toHaveLength(2);
    expect(events).toEqual(['hit', 'miss']);
  });

  it('keeps jittered TTLs within 20 percent of the base TTL', () => {
    expect(marketplaceCacheTtl(1000, () => 0)).toBe(800);
    expect(marketplaceCacheTtl(1000, () => 0.5)).toBe(1000);
    expect(marketplaceCacheTtl(1000, () => 1)).toBe(1200);
  });

  it('starts one fallback load when a shared request exceeds the wait timeout', async () => {
    const cache = cacheMock();
    cache.get.mockResolvedValue(undefined);
    const events: MarketplaceCacheEvent[] = [];
    const responseCache = new MarketplaceResponseCache(
      cache as unknown as Pick<Cache, 'get' | 'set'>,
      (event) => events.push(event),
      jest.fn(),
      DEALS_CACHE_TTL_MS,
      5,
    );
    const slowLoad = jest.fn(() => new Promise<string>(() => undefined));
    const fallbackLoad = jest.fn().mockResolvedValue('fallback');

    void responseCache.getOrLoad('/slow', slowLoad);
    await expect(responseCache.getOrLoad('/slow', fallbackLoad)).resolves.toBe(
      'fallback',
    );
    expect(slowLoad).toHaveBeenCalledTimes(1);
    expect(fallbackLoad).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['miss', 'coalesced', 'miss']);
  });
});
