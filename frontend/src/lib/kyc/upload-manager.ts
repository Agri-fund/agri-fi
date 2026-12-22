/**
 * Persistent KYC upload manager.
 *
 * Uploads are driven by this module (not by component lifecycle) so that tab
 * switches, component unmounts, and page restores do not interrupt or reset
 * progress. State is persisted to IndexedDB (with a localStorage fallback) so
 * pending uploads can be resumed after a tab is restored or the page reloads.
 */

export type UploadStatus =
  | 'pending'
  | 'uploading'
  | 'paused'
  | 'failed'
  | 'completed'
  | 'cancelled';

export interface UploadFileMeta {
  name: string;
  size: number;
  type: string;
  lastModified: number;
}

export interface UploadRecord {
  id: string;
  file: UploadFileMeta;
  /** Real number of bytes confirmed as uploaded by the server. */
  completedBytes: number;
  /** Total bytes expected for this upload. */
  totalBytes: number;
  status: UploadStatus;
  /** Number of attempts made so far. */
  attempts: number;
  /** Whether the upload can be resumed from `completedBytes`. */
  resumable: boolean;
  /** Server-side upload session id, when the backend supports resumable uploads. */
  uploadSessionId?: string;
  /** Last error message, if the upload failed. */
  error?: string;
  /** Timestamp of the last state change. */
  updatedAt: number;
  /** Timestamp when the upload was created. */
  createdAt: number;
}

export interface UploadProgressEvent {
  id: string;
  completedBytes: number;
  totalBytes: number;
  status: UploadStatus;
  error?: string;
}

export interface UploadManagerOptions {
  /** Endpoint that accepts chunked/resumable uploads. */
  endpoint: string;
  /** Chunk size in bytes. Defaults to 1 MiB. */
  chunkSize?: number;
  /** Maximum automatic retry attempts for transient failures. Defaults to 3. */
  maxRetries?: number;
  /** Base delay (ms) for exponential backoff between retries. Defaults to 500. */
  retryBaseDelayMs?: number;
  /** Optional headers (e.g. auth) to include with each request. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Optional fetch implementation (useful for tests). */
  fetchImpl?: typeof fetch;
  /** Storage namespace. Defaults to 'kyc-upload-manager'. */
  storageKey?: string;
  /** Called whenever progress or status changes. */
  onProgress?: (event: UploadProgressEvent) => void;
}

interface PersistedState {
  records: UploadRecord[];
}

interface StorageAdapter {
  load(): Promise<PersistedState>;
  save(state: PersistedState): Promise<void>;
}

const DEFAULT_CHUNK_SIZE = 1024 * 1024;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_STORAGE_KEY = 'kyc-upload-manager';
const DB_NAME = 'kyc-upload-manager-db';
const DB_STORE = 'state';

function isIndexedDBAvailable(): boolean {
  try {
    return typeof indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

function isLocalStorageAvailable(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const probe = '__kyc_upload_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

class IndexedDBStorageAdapter implements StorageAdapter {
  constructor(private readonly key: string) {}

  async load(): Promise<PersistedState> {
    const db = await openDatabase();
    try {
      return await new Promise<PersistedState>((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const store = tx.objectStore(DB_STORE);
        const request = store.get(this.key);
        request.onsuccess = () => {
          const value = request.result as PersistedState | undefined;
          resolve(value && Array.isArray(value.records) ? value : { records: [] });
        };
        request.onerror = () => reject(request.error ?? new Error('Failed to read upload state'));
      });
    } finally {
      db.close();
    }
  }

  async save(state: PersistedState): Promise<void> {
    const db = await openDatabase();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        const store = tx.objectStore(DB_STORE);
        store.put(state, this.key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Failed to persist upload state'));
        tx.onabort = () => reject(tx.error ?? new Error('Upload state transaction aborted'));
      });
    } finally {
      db.close();
    }
  }
}

class LocalStorageAdapter implements StorageAdapter {
  constructor(private readonly key: string) {}

  async load(): Promise<PersistedState> {
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw) return { records: [] };
      const parsed = JSON.parse(raw) as PersistedState;
      return parsed && Array.isArray(parsed.records) ? parsed : { records: [] };
    } catch {
      return { records: [] };
    }
  }

  async save(state: PersistedState): Promise<void> {
    try {
      localStorage.setItem(this.key, JSON.stringify(state));
    } catch {
      // Storage may be full or unavailable; progress still works in-memory.
    }
  }
}

class MemoryStorageAdapter implements StorageAdapter {
  private state: PersistedState = { records: [] };

  async load(): Promise<PersistedState> {
    return { records: this.state.records.map((r) => ({ ...r })) };
  }

  async save(state: PersistedState): Promise<void> {
    this.state = { records: state.records.map((r) => ({ ...r })) };
  }
}

function createStorageAdapter(key: string): StorageAdapter {
  if (isIndexedDBAvailable()) return new IndexedDBStorageAdapter(key);
  if (isLocalStorageAvailable()) return new LocalStorageAdapter(key);
  return new MemoryStorageAdapter();
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class KycUploadManager {
  private readonly endpoint: string;
  private readonly chunkSize: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly headers?: () => Record<string, string> | Promise<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: StorageAdapter;
  private readonly onProgress?: (event: UploadProgressEvent) => void;

  private records = new Map<string, UploadRecord>();
  /** In-memory file handles keyed by upload id (not persisted; restored via re-selection). */
  private files = new Map<string, File>();
  /** Active upload loops keyed by upload id. */
  private active = new Map<string, AbortController>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: UploadManagerOptions) {
    this.endpoint = options.endpoint;
    this.chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.headers = options.headers;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.storage = createStorageAdapter(options.storageKey ?? DEFAULT_STORAGE_KEY);
    this.onProgress = options.onProgress;
  }

  /** Loads persisted state. Safe to call multiple times. */
  async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const state = await this.storage.load();
        for (const record of state.records) {
          // Uploads that were mid-flight when the tab was closed/restored are
          // marked paused so they can be resumed explicitly or automatically.
          if (record.status === 'uploading') {
            record.status = 'paused';
            record.resumable = true;
          }
          this.records.set(record.id, record);
        }
        this.initialized = true;
      })();
    }
    await this.initPromise;
  }

  /** Returns all known uploads, newest first. */
  async getUploads(): Promise<UploadRecord[]> {
    await this.init();
    return Array.from(this.records.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Returns a single upload record, if present. */
  async getUpload(id: string): Promise<UploadRecord | undefined> {
    await this.init();
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  /**
   * Registers a file for upload and starts it immediately.
   * Returns the upload id.
   */
  async addFile(file: File): Promise<string> {
    await this.init();
    const id = generateId();
    const now = Date.now();
    const record: UploadRecord = {
      id,
      file: {
        name: file.name,
        size: file.size,
        type: file.type,
        lastModified: file.lastModified,
      },
      completedBytes: 0,
      totalBytes: file.size,
      status: 'pending',
      attempts: 0,
      resumable: true,
      updatedAt: now,
      createdAt: now,
    };
    this.records.set(id, record);
    this.files.set(id, file);
    await this.persist();
    this.emit(record);
    void this.runUpload(id);
    return id;
  }

  /**
   * Re-attaches a File object to a persisted upload (e.g. after a page reload
   * where the File handle could not be persisted) and optionally resumes it.
   */
  async reattachFile(id: string, file: File, resume = true): Promise<void> {
    await this.init();
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown upload: ${id}`);
    this.files.set(id, file);
    record.totalBytes = file.size;
    record.updatedAt = Date.now();
    await this.persist();
    if (resume && (record.status === 'paused' || record.status === 'failed' || record.status === 'pending')) {
      void this.runUpload(id);
    }
  }

  /** Resumes a paused, failed, or pending upload. */
  async resume(id: string): Promise<void> {
    await this.init();
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown upload: ${id}`);
    if (record.status === 'completed' || record.status === 'cancelled') return;
    if (!this.files.has(id)) {
      record.status = 'paused';
      record.error = 'File must be re-selected to resume this upload.';
      record.updatedAt = Date.now();
      await this.persist();
      this.emit(record);
      return;
    }
    void this.runUpload(id);
  }

  /** Retries a failed upload from its last confirmed byte offset. */
  async retry(id: string): Promise<void> {
    await this.init();
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown upload: ${id}`);
    if (record.status !== 'failed') return;
    record.attempts = 0;
    record.error = undefined;
    record.status = 'pending';
    record.updatedAt = Date.now();
    await this.persist();
    this.emit(record);
    await this.resume(id);
  }

  /** Pauses an in-flight upload, preserving completed bytes for resume. */
  async pause(id: string): Promise<void> {
    await this.init();
    const record = this.records.get(id);
    if (!record) return;
    const controller = this.active.get(id);
    if (controller) {
      controller.abort();
      this.active.delete(id);
    }
    if (record.status === 'uploading' || record.status === 'pending') {
      record.status = 'paused';
      record.resumable = true;
      record.updatedAt = Date.now();
      await this.persist();
      this.emit(record);
    }
  }

  /** Cancels an upload and removes its persisted state. */
  async cancel(id: string): Promise<void> {
    await this.init();
    const controller = this.active.get(id);
    if (controller) {
      controller.abort();
      this.active.delete(id);
    }
    const record = this.records.get(id);
    if (record) {
      record.status = 'cancelled';
      record.updatedAt = Date.now();
      this.emit(record);
    }
    this.files.delete(id);
    this.records.delete(id);
    await this.persist();
  }

  /** Resumes all uploads that were interrupted (e.g. after tab restoration). */
  async resumePending(): Promise<void> {
    await this.init();
    for (const record of this.records.values()) {
      if (
        (record.status === 'paused' || record.status === 'pending') &&
        this.files.has(record.id)
      ) {
        void this.runUpload(record.id);
      }
    }
  }

  /** Aborts all in-flight uploads without discarding persisted state. */
  abortAll(): void {
    for (const controller of this.active.values()) {
      controller.abort();
    }
    this.active.clear();
  }

  private async runUpload(id: string): Promise<void> {
    const record = this.records.get(id);
    const file = this.files.get(id);
    if (!record || !file) return;
    if (this.active.has(id)) return;
    if (record.status === 'completed' || record.status === 'cancelled') return;

    const controller = new AbortController();
    this.active.set(id, controller);

    record.status = 'uploading';
    record.error = undefined;
    record.updatedAt = Date.now();
    await this.persist();
    this.emit(record);

    try {
      await this.uploadLoop(record, file, controller.signal);
    } catch (err) {
      if (controller.signal.aborted) {
        // Paused or cancelled: state already updated by pause()/cancel().
        if (record.status === 'uploading') {
          record.status = 'paused';
          record.resumable = true;
          record.updatedAt = Date.now();
          await this.persist();
          this.emit(record);
        }
      } else {
        record.status = 'failed';
        record.resumable = true;
        record.error = err instanceof Error ? err.message : String(err);
        record.updatedAt = Date.now();
        await this.persist();
        this.emit(record);
      }
    } finally {
      if (this.active.get(id) === controller) {
        this.active.delete(id);
      }
    }
  }

  private async uploadLoop(
    record: UploadRecord,
    file: File,
    signal: AbortSignal,
  ): Promise<void> {
    while (record.completedBytes < record.totalBytes) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');

      const start = record.completedBytes;
      const end = Math.min(start + this.chunkSize, record.totalBytes);
      const chunk = file.slice(start, end);

      let attempt = 0;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        attempt += 1;
        record.attempts += 1;
        try {
          const result = await this.sendChunk(record, chunk, start, end, signal);
          // Only advance by bytes the server actually confirmed.
          const confirmed = Math.max(0, Math.min(result.completedBytes, record.totalBytes));
          record.completedBytes = confirmed;
          if (result.uploadSessionId) {
            record.uploadSessionId = result.uploadSessionId;
          }
          record.updatedAt = Date.now();
          await this.persist();
          this.emit(record);
          break;
        } catch (err) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const transient = err instanceof UploadHttpError ? isTransientStatus(err.status) : true;
          if (!transient || attempt > this.maxRetries) {
            throw err;
          }
          const backoff = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
          await delay(backoff);
        }
      }
    }

    record.completedBytes = record.totalBytes;
    record.status = 'completed';
    record.resumable = false;
    record.error = undefined;
    record.updatedAt = Date.now();
    await this.persist();
    this.emit(record);
  }

  private async sendChunk(
    record: UploadRecord,
    chunk: Blob,
    start: number,
    end: number,
    signal: AbortSignal,
  ): Promise<{ completedBytes: number; uploadSessionId?: string }> {
    const extraHeaders = this.headers ? await this.headers() : {};
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Upload-Id': record.id,
      'X-Upload-Offset': String(start),
      'X-Upload-Length': String(end - start),
      'X-Upload-Total': String(record.totalBytes),
      'X-Upload-File-Name': encodeURIComponent(record.file.name),
      ...extraHeaders,
    };
    if (record.uploadSessionId) {
      headers['X-Upload-Session'] = record.uploadSessionId;
    }

    const response = await this.fetchImpl(this.endpoint, {
      method: 'PUT',
      headers,
      body: chunk,
      signal,
    });

    if (!response.ok) {
      throw new UploadHttpError(response.status, `Upload failed with status ${response.status}`);
    }

    let completedBytes = end;
    let uploadSessionId: string | undefined;
    try {
      const data = (await response.json()) as {
        completedBytes?: number;
        uploadSessionId?: string;
      };
      if (typeof data.completedBytes === 'number') {
        completedBytes = data.completedBytes;
      }
      if (typeof data.uploadSessionId === 'string') {
        uploadSessionId = data.uploadSessionId;
      }
    } catch {
      // Non-JSON response: assume the full chunk was accepted.
    }

    return { completedBytes, uploadSessionId };
  }

  private emit(record: UploadRecord): void {
    if (!this.onProgress) return;
    this.onProgress({
      id: record.id,
      completedBytes: record.completedBytes,
      totalBytes: record.totalBytes,
      status: record.status,
      error: record.error,
    });
  }

  private persist(): Promise<void> {
    const snapshot: PersistedState = {
      records: Array.from(this.records.values()).map((r) => ({ ...r })),
    };
    this.persistChain = this.persistChain
      .then(() => this.storage.save(snapshot))
      .catch(() => {
        // Persistence failures should not break active uploads.
      });
    return this.persistChain;
  }
}

class UploadHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'UploadHttpError';
  }
}

export default KycUploadManager;