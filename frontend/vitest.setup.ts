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

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

vi.mock("@stellar/freighter-api", () => ({
  isConnected: vi.fn(),
  getPublicKey: vi.fn(),
  signTransaction: vi.fn(),
}));

// Reset offline/date-related state between tests so timezone and connectivity
// assertions do not leak across test files.
afterEach(() => {
  onlineState = true;
  indexedDbStores.clear();
  localStorageValues.clear();
});