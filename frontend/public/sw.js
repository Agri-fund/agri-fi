/**
 * AgriFi Service Worker — Offline-First Caching & Web Push Notifications
 *
 * Implements:
 * - Cache-first strategy for static assets (images, fonts, CSS, JS)
 * - Stale-while-revalidate for API read endpoints (deals, investments)
 * - Network-first for critical resources (HTML)
 * - Web push notifications for milestones and escrow alerts
 * - Cache invalidation on logout
 */

/* global self, clients */

const CACHE_NAME = "agri-fi-v1";
const RUNTIME_CACHE = "agri-fi-runtime-v1";
const API_CACHE = "agri-fi-api-v1";
const OFFLINE_URL = "/offline.html";

// Assets to cache on install (app shell)
const STATIC_ASSETS = [
  "/",
  "/offline.html",
  "/icon-192.png",
  "/icon-512.png",
  "/manifest.json",
];

// API endpoints that support stale-while-revalidate (read-only operations)
const CACHEABLE_API_PATTERNS = [
  /^\/api\/v\d+\/trade-deals/,
  /^\/api\/v\d+\/investments/,
  /^\/api\/v\d+\/users\/notifications/,
  /^\/api\/v\d+\/dashboard/,
  /^\/api\/v\d+\/marketplace/,
];

// ── Install: cache static assets and skip waiting ────────────────────────────
self.addEventListener("install", (event) => {
  console.log("[SW] Install event");

  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => {
        console.log("[SW] Caching app shell");
        return cache.addAll(STATIC_ASSETS);
      })
      .catch((err) => {
        console.warn("[SW] Cache addAll failed:", err);
      }),
  );

  self.skipWaiting();
});

// ── Activate: cleanup old caches and claim clients ──────────────────────────
self.addEventListener("activate", (event) => {
  console.log("[SW] Activate event");

  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (
            cacheName !== CACHE_NAME &&
            cacheName !== RUNTIME_CACHE &&
            cacheName !== API_CACHE &&
            cacheName !== KYC_UPLOAD_CACHE
          ) {
            console.log("[SW] Deleting old cache:", cacheName);
            return caches.delete(cacheName);
          }
        }),
      );
    }),
  );

  return clients.claim();
});

// ── Message: handle cache invalidation and other commands from client ────────
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "AGRIFI_OFFLINE_SYNC") {
    event.waitUntil(
      (async () => {
        // Notify active clients so they can replay the persisted mutation queue
        await notifyClientsOfSync();
        await self.registration.showNotification("AgriFi sync", {
          body: "Offline changes are ready to synchronize.",
          icon: "/icon-192.png",
          tag: "agrifi-offline-sync",
          data: { url: "/", eventType: "sync" },
        });
      })(),
    );
  }
  if (event.data && event.data.type === "AGRIFI_QUEUE_MUTATION") {
    // A mutation was queued while offline; ask the browser to retry when online
    event.waitUntil(registerBackgroundSync());
  }
  if (event.data && event.data.type === "AGRIFI_SYNC_REQUEST") {
    event.waitUntil(notifyClientsOfSync());
  }
  if (event.data && event.data.type === "AGRIFI_KYC_UPLOAD_STATE") {
    // Persist the latest KYC upload progress snapshot so a suspended or
    // restored tab can resume from real completed bytes instead of zero.
    event.waitUntil(persistKycUploadState(event.data.payload));
  }
  if (event.data && event.data.type === "AGRIFI_KYC_UPLOAD_QUERY") {
    event.waitUntil(notifyKycUploadState(event.source));
  }
  if (event.data && event.data.type === "AGRIFI_KYC_UPLOAD_RESUME") {
    // Tab restored / reconnected: ask clients to resume pending uploads and
    // replay any completed-but-unacknowledged chunks.
    event.waitUntil(notifyClientsOfKycResume(event.data.payload));
  }
  if (event.data && event.data.type === "CLEAR_CACHE") {
    console.log("[SW] Clear cache command received");
    event.waitUntil(
      Promise.all([
        caches.delete(API_CACHE),
        caches.delete(RUNTIME_CACHE),
        caches.delete(KYC_UPLOAD_CACHE),
      ]).then(() => {
        console.log("[SW] Caches cleared on logout");
      }),
    );
  }
});

// ── Offline mutation queue helpers ───────────────────────────────────────────
const SYNC_TAG = "agrifi-offline-sync";
const KYC_UPLOAD_CACHE = "agri-fi-kyc-uploads-v1";
const KYC_UPLOAD_STATE_KEY = "/__agrifi__/kyc-upload-state";

// ── KYC upload state persistence helpers ─────────────────────────────────────
// Upload progress is stored in the Cache API (available to the SW even when
// the tab is backgrounded or suspended) keyed by a synthetic request URL.
async function persistKycUploadState(payload) {
  if (!payload || typeof payload !== "object") return;
  try {
    const cache = await caches.open(KYC_UPLOAD_CACHE);
    const existing = await readKycUploadState();
    const merged = mergeKycUploadState(existing, payload);
    await cache.put(
      KYC_UPLOAD_STATE_KEY,
      new Response(JSON.stringify(merged), {
        headers: {
          "Content-Type": "application/json",
          "X-AgriFi-Updated-At": String(Date.now()),
        },
      }),
    );
  } catch (err) {
    console.warn("[SW] Failed to persist KYC upload state:", err);
  }
}

async function readKycUploadState() {
  try {
    const cache = await caches.open(KYC_UPLOAD_CACHE);
    const response = await cache.match(KYC_UPLOAD_STATE_KEY);
    if (!response) return { uploads: {} };
    return await response.json();
  } catch {
    return { uploads: {} };
  }
}

function mergeKycUploadState(existing, incoming) {
  const base = existing && existing.uploads ? existing : { uploads: {} };
  const uploads = { ...base.uploads };
  const incomingUploads = incoming.uploads || {};

  Object.keys(incomingUploads).forEach((id) => {
    const prev = uploads[id] || {};
    const next = incomingUploads[id] || {};
    // Never regress completed bytes: keep the highest observed value so a
    // restored tab reflects real progress rather than a visual reset.
    const completedBytes = Math.max(
      Number(prev.completedBytes) || 0,
      Number(next.completedBytes) || 0,
    );
    uploads[id] = {
      ...prev,
      ...next,
      completedBytes,
      updatedAt: Date.now(),
    };
  });

  return { uploads, updatedAt: Date.now() };
}

async function notifyKycUploadState(targetClient) {
  const state = await readKycUploadState();
  if (targetClient && typeof targetClient.postMessage === "function") {
    targetClient.postMessage({ type: "AGRIFI_KYC_UPLOAD_STATE", state });
    return;
  }
  const clientList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  clientList.forEach((client) => {
    client.postMessage({ type: "AGRIFI_KYC_UPLOAD_STATE", state });
  });
}

async function notifyClientsOfKycResume(payload) {
  const state = await readKycUploadState();
  const clientList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  clientList.forEach((client) => {
    client.postMessage({
      type: "AGRIFI_KYC_UPLOAD_RESUME",
      state,
      reason: payload && payload.reason ? payload.reason : "restore",
    });
  });
}

async function notifyClientsOfSync() {
  const clientList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  clientList.forEach((client) => {
    client.postMessage({ type: "AGRIFI_OFFLINE_SYNC" });
  });
}

async function registerBackgroundSync() {
  if (!self.registration || !("sync" in self.registration)) {
    // Background Sync unsupported: clients will replay on reconnect/refresh
    return;
  }
  try {
    await self.registration.sync.register(SYNC_TAG);
  } catch (err) {
    console.warn("[SW] Background sync registration failed:", err);
  }
}

// ── Fetch: route requests to appropriate caching strategy ────────────────────
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // KYC document uploads: never cache, but keep them alive in the background
  // and report real completed bytes back to the page.
  if (isKycUploadRequest(url.pathname, request.method)) {
    event.respondWith(handleKycUploadRequest(event));
    return;
  }

  // Skip non-GET requests
  if (request.method !== "GET") {
    return;
  }

  // Skip chrome extensions and other non-http(s) requests
  if (!url.protocol.startsWith("http")) {
    return;
  }

  // API calls: stale-while-revalidate for cacheable read endpoints
  if (isCacheableApiEndpoint(url.pathname)) {
    event.respondWith(staleWhileRevalidateStrategy(request));
    return;
  }

  // API calls (other): network-first with offline fallback
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirstStrategy(request));
    return;
  }

  // Static assets (JS, CSS, images, fonts): cache-first
  if (
    url.pathname.match(/\.(js|css|png|jpg|jpeg|gif|svg|woff|woff2|ttf|eot)$/)
  ) {
    event.respondWith(cacheFirstStrategy(request));
    return;
  }

  // Documents (HTML): network-first with cache fallback
  event.respondWith(networkFirstStrategy(request));
});

// ── Check if API endpoint is cacheable ────────────────────────────────────────
function isCacheableApiEndpoint(pathname) {
  return CACHEABLE_API_PATTERNS.some((pattern) => pattern.test(pathname));
}

// ── KYC upload handling ───────────────────────────────────────────────────────
function isKycUploadRequest(pathname, method) {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") {
    return false;
  }
  return /^\/api\/v\d+\/kyc\/(documents|uploads)/.test(pathname);
}

async function handleKycUploadRequest(event) {
  const { request } = event;
  const uploadId =
    request.headers.get("X-AgriFi-Upload-Id") ||
    new URL(request.url).searchParams.get("uploadId") ||
    "anonymous";

  try {
    const response = await fetch(request);

    if (response.ok) {
      await persistKycUploadState({
        uploads: {
          [uploadId]: {
            status: "completed",
            completedBytes:
              Number(request.headers.get("Content-Length")) || 0,
          },
        },
      });
    } else {
      await persistKycUploadState({
        uploads: {
          [uploadId]: {
            status: "failed",
            retryable: response.status >= 500 || response.status === 429,
            errorStatus: response.status,
          },
        },
      });
    }

    return response;
  } catch (error) {
    // Network interruption (e.g. tab backgrounded / offline): mark as pending
    // so the client can retry or resume when connectivity returns.
    await persistKycUploadState({
      uploads: {
        [uploadId]: {
          status: "pending",
          retryable: true,
          error: String(error && error.message ? error.message : error),
        },
      },
    });

    return new Response(
      JSON.stringify({
        error: "Upload interrupted",
        uploadId,
        retryable: true,
      }),
      {
        status: 503,
        statusText: "Service Unavailable",
        headers: { "Content-Type": "application/json" },
      },
    );
  }
}

// ── Stale-while-revalidate: return cache immediately, update in background ────
async function staleWhileRevalidateStrategy(request) {
  const cache = await caches.open(API_CACHE);
  const cachedResponse = await cache.match(request);

  // Return cached response immediately while fetching in background
  const fetchPromise = fetch(request)
    .then((response) => {
      // Cache successful responses
      if (response.ok) {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => {
      // Network failed, but we already returned cached response above
      return cachedResponse;
    });

  // Return cached response immediately (or fetch if no cache)
  return cachedResponse || fetchPromise;
}

// ── Network-first strategy: try network, fallback to cache or offline page ────
async function networkFirstStrategy(request) {
  try {
    const response = await fetch(request);

    // Cache successful responses for future use
    if (response.ok) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, response.clone());
    }

    return response;
  } catch (error) {
    console.log("[SW] Network request failed, trying cache:", request.url);

    // Try cache
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }

    // Return offline page for navigation requests
    if (request.mode === "navigate") {
      return (
        caches.match(OFFLINE_URL) ||
        new Response("You are offline", {
          status: 503,
          statusText: "Service Unavailable",
          headers: new Headers({
            "Content-Type": "text/plain",
          }),
        })
      );
    }

    // Return 503 error response for other requests
    return new Response("Network unavailable", {
      status: 503,
      statusText: "Service Unavailable",
      headers: new Headers({
        "Content-Type": "text/plain",
      }),
    });
  }
}

// ── Cache-first strategy: try cache, fallback to network ──────────────────────
async function cacheFirstStrategy(request) {
  try {
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
      return cachedResponse;
    }

    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(RUNTIME_CACHE);
      cache.put(request, response.clone());
    }

    return response;
  } catch (error) {
    console.log("[SW] Cache and network both failed:", request.url);

    // Return a placeholder response for failed static assets
    if (request.destination === "image") {
      return new Response(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect fill="#ccc"/></svg>',
        { headers: { "Content-Type": "image/svg+xml" } },
      );
    }

    return new Response("Asset unavailable", {
      status: 503,
      statusText: "Service Unavailable",
    });
  }
}

// ── Background sync: prompt active clients to replay the IndexedDB queue ──────
self.addEventListener("sync", (event) => {
  if (event.tag !== SYNC_TAG) return;
  event.waitUntil(
    (async () => {
      // Ask every open client to replay the persisted mutation queue
      await notifyClientsOfSync();
      // Also nudge clients to resume any interrupted KYC uploads
      await notifyClientsOfKycResume({ reason: "sync" });

      // If no client is open, open the app so queued work can be replayed
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      if (clientList.length === 0 && self.clients.openWindow) {
        await self.clients.openWindow("/");
      }
    })(),
  );
});

// ── Periodic sync (where supported): keep queued work draining ───────────────
self.addEventListener("periodicsync", (event) => {
  if (event.tag !== SYNC_TAG) return;
  event.waitUntil(
    (async () => {
      await notifyClientsOfSync();
      await notifyClientsOfKycResume({ reason: "periodic" });
    })(),
  );
});

// ── Push: display a notification for every incoming push message ─────────────
self.addEventListener("push", (event) => {
  let data = {
    title: "AgriFi",
    body: "You have a new notification.",
    icon: "/icon-192.png",
    badge: "/icon-badge.png",
    tag: "agri-fi-push",
    url: "/",
    eventType: "alert",
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      // Payload may be plain text
      data.body = event.data.text();
    }
  }

  const { title, body, icon, badge, url, eventType, ...rest } = data;
  const notificationTag = data.tag || `agri-fi-${eventType || "notification"}`;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon,
      badge,
      tag: notificationTag,
      data: { url, eventType, ...rest },
      requireInteraction: false,
      vibrate: [200, 100, 200],
    }),
  );
});

// ── Notification click: focus or open the relevant app URL ───────────────────
self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const targetPath =
    event.notification.data && event.notification.data.url
      ? event.notification.data.url
      : "/";

  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((windowClients) => {
        // If an open window matches the target origin/path, focus and navigate it
        for (const client of windowClients) {
          const clientUrl = new URL(client.url, self.location.origin);
          const targetParsed = new URL(targetUrl);
          if (clientUrl.pathname === targetParsed.pathname && "focus" in client) {
            return client.focus();
          }
        }
        // If an open window from our app exists, focus and navigate to target URL
        for (const client of windowClients) {
          if ("focus" in client && "navigate" in client) {
            client.focus();
            return client.navigate(targetUrl);
          }
        }
        // Otherwise open a new window
        if (clients.openWindow) {
          return clients.openWindow(targetUrl);
        }
      }),
  );
});
