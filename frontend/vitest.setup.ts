import "@testing-library/jest-dom";
import { vi } from "vitest";

// Keep the existing test suite source-compatible while it moves to Vitest.
Object.assign(globalThis, { jest: vi });

// Mock Next.js router
vi.mock("next/navigation", () => ({
  useRouter() {
    return {
      push: vi.fn(),
      replace: vi.fn(),
      prefetch: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      refresh: vi.fn(),
    };
  },
  useSearchParams() {
    return new URLSearchParams();
  },
  usePathname() {
    return "/";
  },
}));

// Mock next-intl so components using useTranslations/useLocale work without a provider
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
  useFormatter: () => ({
    number: (value: number) => String(value),
    dateTime: (value: Date) => value.toISOString(),
  }),
}));

const localStorageValues = new Map<string, string>();
const localStorageMock = {
  getItem: vi.fn((key: string) => localStorageValues.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => localStorageValues.set(key, value)),
  removeItem: vi.fn((key: string) => localStorageValues.delete(key)),
  clear: vi.fn(() => localStorageValues.clear()),
  key: vi.fn((index: number) => Array.from(localStorageValues.keys())[index] ?? null),
  get length() {
    return localStorageValues.size;
  },
};
Object.defineProperty(global, "localStorage", {
  value: localStorageMock,
  writable: true,
});

// In-memory IndexedDB mock so offline mutation queues can persist across tests
type MockIDBRequest = {
  result: unknown;
  error: unknown;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onupgradeneeded?: ((event: unknown) => void) | null;
};

const indexedDbStores = new Map<string, Map<string, Map<string, unknown>>>();

const createMockRequest = (result: unknown): MockIDBRequest => {
  const request: MockIDBRequest = {
    result,
    error: null,
    onsuccess: null,
    onerror: null,
  };
  queueMicrotask(() => request.onsuccess?.({ target: request }));
  return request;
};

const createMockObjectStore = (store: Map<string, unknown>) => ({
  put: vi.fn((value: { id?: string }, key?: string) => {
    const id = key ?? value?.id ?? String(store.size);
    store.set(id, value);
    return createMockRequest(id);
  }),
  add: vi.fn((value: { id?: string }, key?: string) => {
    const id = key ?? value?.id ?? String(store.size);
    store.set(id, value);
    return createMockRequest(id);
  }),
  get: vi.fn((key: string) => createMockRequest(store.get(key))),
  getAll: vi.fn(() => createMockRequest(Array.from(store.values()))),
  delete: vi.fn((key: string) => {
    store.delete(key);
    return createMockRequest(undefined);
  }),
  clear: vi.fn(() => {
    store.clear();
    return createMockRequest(undefined);
  }),
});

const createMockDatabase = (name: string) => {
  if (!indexedDbStores.has(name)) {
    indexedDbStores.set(name, new Map());
  }
  const stores = indexedDbStores.get(name)!;
  return {
    name,
    objectStoreNames: {
      contains: (storeName: string) => stores.has(storeName),
    },
    createObjectStore: vi.fn((storeName: string) => {
      if (!stores.has(storeName)) {
        stores.set(storeName, new Map());
      }
      return createMockObjectStore(stores.get(storeName)!);
    }),
    transaction: vi.fn((storeNames: string | string[]) => {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames];
      const tx = {
        objectStore: (storeName: string) => {
          if (!stores.has(storeName)) {
            stores.set(storeName, new Map());
          }
          return createMockObjectStore(stores.get(storeName)!);
        },
        oncomplete: null as ((event: unknown) => void) | null,
        onerror: null as ((event: unknown) => void) | null,
        onabort: null as ((event: unknown) => void) | null,
      };
      queueMicrotask(() => tx.oncomplete?.({ target: tx }));
      return tx;
    }),
    close: vi.fn(),
    _storeNames: names,
  };
};

const indexedDbMock = {
  open: vi.fn((name: string) => {
    const request: MockIDBRequest = {
      result: null,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    queueMicrotask(() => {
      const db = createMockDatabase(name);
      request.result = db;
      request.onupgradeneeded?.({ target: request });
      request.onsuccess?.({ target: request });
    });
    return request;
  }),
  deleteDatabase: vi.fn((name: string) => {
    indexedDbStores.delete(name);
    return createMockRequest(undefined);
  }),
  databases: vi.fn(async () => Array.from(indexedDbStores.keys()).map((name) => ({ name, version: 1 }))),
};

Object.defineProperty(global, "indexedDB", {
  value: indexedDbMock,
  writable: true,
});

// Offline/online state helpers for offline mutation queue tests
let onlineState = true;
Object.defineProperty(navigator, "onLine", {
  get: () => onlineState,
  configurable: true,
});

const setOnlineState = (online: boolean) => {
  onlineState = online;
  const event = new Event(online ? "online" : "offline");
  window.dispatchEvent(event);
};

// Reset helpers for upload-state persistence tests (KYC upload progress)
const resetUploadState = () => {
  indexedDbStores.clear();
  for (const key of Array.from(localStorageValues.keys())) {
    if (/upload|kyc|progress|resume/i.test(key)) {
      localStorageValues.delete(key);
    }
  }
};

Object.assign(globalThis, {
  __setOnlineState: setOnlineState,
  __resetIndexedDB: () => indexedDbStores.clear(),
  __resetLocalStorage: () => {
    localStorageValues.clear();
    localStorageMock.getItem.mockClear();
    localStorageMock.setItem.mockClear();
    localStorageMock.removeItem.mockClear();
    localStorageMock.clear.mockClear();
  },
  __resetUploadState: resetUploadState,
});

try {
  Object.defineProperty(window, "location", {
    value: { ...window.location, reload: vi.fn() },
    writable: true,
  });
} catch {
  // Location property is already mocked in test environment
}

global.fetch = vi.fn();

// Controllable matchMedia mock so theme and high-contrast queries can be toggled in tests.
type MediaQueryListener = (event: MediaQueryListEvent) => void;

const mediaQueryState = new Map<string, boolean>();
const mediaQueryListeners = new Map<string, Set<MediaQueryListener>>();

const matchesMediaQuery = (query: string): boolean => {
  if (mediaQueryState.has(query)) {
    return mediaQueryState.get(query)!;
  }
  // Default: light theme, no reduced motion, no forced colors / high contrast.
  if (/prefers-color-scheme:\s*dark/i.test(query)) return false;
  if (/prefers-contrast:\s*more/i.test(query)) return false;
  if (/forced-colors:\s*active/i.test(query)) return false;
  if (/prefers-reduced-motion:\s*reduce/i.test(query)) return false;
  return false;
};

const createMediaQueryList = (query: string): MediaQueryList => {
  const listeners = mediaQueryListeners.get(query) ?? new Set<MediaQueryListener>();
  mediaQueryListeners.set(query, listeners);
  const mql = {
    get matches() {
      return matchesMediaQuery(query);
    },
    media: query,
    onchange: null as MediaQueryListener | null,
    addListener: (listener: MediaQueryListener) => {
      listeners.add(listener);
    },
    removeListener: (listener: MediaQueryListener) => {
      listeners.delete(listener);
    },
    addEventListener: (_type: string, listener: MediaQueryListener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: MediaQueryListener) => {
      listeners.delete(listener);
    },
    dispatchEvent: (event: Event) => {
      listeners.forEach((listener) => listener(event as MediaQueryListEvent));
      return true;
    },
  };
  return mql as unknown as MediaQueryList;
};

const setMediaQuery = (query: string, matches: boolean) => {
  mediaQueryState.set(query, matches);
  const listeners = mediaQueryListeners.get(query);
  if (listeners) {
    const event = { matches, media: query } as MediaQueryListEvent;
    listeners.forEach((listener) => listener(event));
  }
};

const setThemePreference = (theme: "light" | "dark") => {
  setMediaQuery("(prefers-color-scheme: dark)", theme === "dark");
  setMediaQuery("(prefers-color-scheme: light)", theme === "light");
};

const setHighContrastMode = (enabled: boolean) => {
  setMediaQuery("(prefers-contrast: more)", enabled);
  setMediaQuery("(forced-colors: active)", enabled);
};

const resetMediaQueries = () => {
  mediaQueryState.clear();
  mediaQueryListeners.clear();
};

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => createMediaQueryList(query)),
});

Object.assign(globalThis, {
  __setMediaQuery: setMediaQuery,
  __setThemePreference: setThemePreference,
  __setHighContrastMode: setHighContrastMode,
  __resetMediaQueries: resetMediaQueries,
});

vi.mock("@stellar/freighter-api", () => ({
  isConnected: vi.fn(),
  getPublicKey: vi.fn(),
  signTransaction: vi.fn(),
}));

// Fee breakdown fetch helpers: tests can register deterministic fee responses
// without hitting the network.
type FeeBreakdownResponse = {
  grossAmount: string;
  platformFee: string;
  netAmount: string;
  feeRate?: string;
  tier?: string;
  exceptions?: string[];
};

const feeBreakdownResponses = new Map<string, FeeBreakdownResponse>();

const registerFeeBreakdownResponse = (key: string, response: FeeBreakdownResponse) => {
  feeBreakdownResponses.set(key, response);
};

const resetFeeBreakdownMocks = () => {
  feeBreakdownResponses.clear();
  (global.fetch as unknown as ReturnType<typeof vi.fn>)?.mockReset?.();
  global.fetch = vi.fn();
};

const installFeeBreakdownFetchMock = () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const matchKey = Array.from(feeBreakdownResponses.keys()).find((key) => url.includes(key));
    if (!matchKey) {
      return new Response(JSON.stringify({ message: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify(feeBreakdownResponses.get(matchKey)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
};

Object.assign(globalThis, {
  __registerFeeBreakdownResponse: registerFeeBreakdownResponse,
  __resetFeeBreakdownMocks: resetFeeBreakdownMocks,
  __installFeeBreakdownFetchMock: installFeeBreakdownFetchMock,
});

// Reset offline/date-related state between tests so timezone and connectivity
// assertions do not leak across test files.
afterEach(() => {
  onlineState = true;
  indexedDbStores.clear();
  localStorageValues.clear();
  resetMediaQueries();
  feeBreakdownResponses.clear();
});