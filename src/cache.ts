import { cacheError } from "./errors.js";
import type { ScanIndexEntry, SelectedImageAsset } from "./types.js";

const DB_NAME = "gennoctua_personalize_v1";
const DB_VERSION = 1;

const STORE = {
  selected_images: "selected_images",
  personalized_results: "personalized_results",
  active_jobs: "active_jobs",
  sdk_metadata: "sdk_metadata",
} as const;

type SerializedBlob = {
  __serializedBlob: true;
  bytes: ArrayBuffer;
  type: string;
  name?: string;
  lastModified?: number;
};

type StoredSelectedImageAsset = Omit<SelectedImageAsset, "blob"> & {
  blob: SerializedBlob | Blob;
};

type StoredScanIndexEntry = Omit<ScanIndexEntry, "blob"> & {
  blob: SerializedBlob | File | Blob;
};

const DEFAULT_MAX_RESULT_COUNT = 200;
const DEFAULT_MAX_RESULT_BYTES = 75 * 1024 * 1024;
const REMOTE_URL_MAX_AGE_MS = 2 * 60 * 1000;   // 10 Dec 2026: our copy is deleted within ~2 min of being made

export type CacheServiceOptions = {
  maxResultCount?: number;
  maxResultBytes?: number;
};

type PersonalizedResultRecord = {
  key: string;
  imageUrl: string;
  /** Safari-safe image bytes persisted privately on-device for 30-day offline/post-24h playback. */
  bytes?: ArrayBuffer;
  contentType?: string;
  size?: number;
  cachedAt: number;
  lastUsedAt?: number;
  ttlMs: number;
};

type ResultMeta = {
  key: string;
  size: number;
  cachedAt: number;
  lastUsedAt: number;
  ttlMs: number;
};

function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const name = typeof err === "object" && "name" in err ? String((err as { name?: unknown }).name ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || /quota/i.test(msg);
}

type ActiveJobRecord = {
  key: string;
  jobId: string;
  startedAt: number;
};

type SelectedImagesRecord = {
  key: string;
  assets: StoredSelectedImageAsset[];
  cachedAt: number;
  ttlMs: number;
};

type ProfileRecord = {
  key: string;
  assets: StoredSelectedImageAsset[];
  /** hash → GCS URL, populated as background uploads complete */
  profileUrls: Record<string, string>;
  /** v0.2+: persisted scan index for measurement handoff */
  scanIndex?: StoredScanIndexEntry[];
  cachedAt: number;
  ttlMs: number;
};

// ─── Binary serialization helpers (Safari / iOS WebKit IDB compatibility) ─────
// Safari's IndexedDB implementation frequently fails silently or throws
// UnknownError/DataCloneError when storing File/Blob objects directly.
// Converting Blobs to ArrayBuffer before opening the IDB transaction avoids
// WebKit's Blob storage bug while keeping full backwards compatibility with
// legacy v0.3.2 records that stored native Blobs.

function formatIdbError(err: unknown): string {
  if (err instanceof Error) {
    return err.name && err.name !== "Error" ? `${err.name}: ${err.message}` : err.message;
  }
  return String(err ?? "unknown error");
}

function toBlobPart(bytes: unknown): ArrayBuffer | null {
  if (
    bytes instanceof ArrayBuffer ||
    Object.prototype.toString.call(bytes) === "[object ArrayBuffer]"
  ) {
    return bytes as ArrayBuffer;
  }
  if (ArrayBuffer.isView(bytes)) {
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
  }
  return null;
}

function isSerializedBlob(value: unknown): value is SerializedBlob {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.__serializedBlob === true && toBlobPart(v.bytes) !== null;
}

async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result);
      } else {
        reject(new Error("FileReader did not return an ArrayBuffer"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
}

async function serializeBlob(
  blob: Blob,
  dedupe?: Map<Blob, Promise<SerializedBlob>>,
): Promise<SerializedBlob> {
  if (isSerializedBlob(blob)) return blob;
  if (dedupe) {
    const existing = dedupe.get(blob);
    if (existing) return existing;
  }
  const promise = (async (): Promise<SerializedBlob> => {
    const bytes = await blobToArrayBuffer(blob);
    const serialized: SerializedBlob = {
      __serializedBlob: true,
      bytes,
      type: blob.type || "image/jpeg",
    };
    const maybeFile = blob as Partial<File>;
    if (typeof maybeFile.name === "string" && maybeFile.name.length > 0) {
      serialized.name = maybeFile.name;
    }
    if (typeof maybeFile.lastModified === "number") {
      serialized.lastModified = maybeFile.lastModified;
    }
    return serialized;
  })();
  dedupe?.set(blob, promise);
  return promise;
}

function deserializeBlob(value: unknown, fallbackName?: string): Blob | null {
  if (isSerializedBlob(value)) {
    const part = toBlobPart(value.bytes);
    if (!part) return null;
    const type = value.type || "image/jpeg";
    const name = value.name || fallbackName;
    if (name && typeof File !== "undefined") {
      try {
        return new File([part], name, {
          type,
          lastModified: typeof value.lastModified === "number" ? value.lastModified : Date.now(),
        });
      } catch {
        // Older WebViews without File constructor fall back to Blob
      }
    }
    return new Blob([part], { type });
  }
  // Backwards compatibility: legacy v0.3.2 records stored native Blob/File directly
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return value;
  }
  return null;
}

async function serializeAssets(
  assets: SelectedImageAsset[],
  dedupe?: Map<Blob, Promise<SerializedBlob>>,
): Promise<StoredSelectedImageAsset[]> {
  return Promise.all(
    assets.map(async (asset) => ({
      ...asset,
      blob: await serializeBlob(asset.blob, dedupe),
    })),
  );
}

function deserializeAssets(rawAssets: StoredSelectedImageAsset[]): SelectedImageAsset[] {
  const out: SelectedImageAsset[] = [];
  for (const raw of rawAssets) {
    if (!raw) continue;
    const blob = deserializeBlob(raw.blob);
    if (!blob || blob.size === 0) continue;
    out.push({ ...raw, blob });
  }
  return out;
}

async function serializeScanIndex(
  scanIndex: ScanIndexEntry[],
  dedupe?: Map<Blob, Promise<SerializedBlob>>,
): Promise<StoredScanIndexEntry[]> {
  return Promise.all(
    scanIndex.map(async (entry) => ({
      ...entry,
      blob: await serializeBlob(entry.blob, dedupe),
    })),
  );
}

function deserializeScanIndex(rawEntries?: StoredScanIndexEntry[]): ScanIndexEntry[] | undefined {
  if (!rawEntries) return undefined;
  const out: ScanIndexEntry[] = [];
  for (const raw of rawEntries) {
    if (!raw) continue;
    const restored = deserializeBlob(raw.blob, raw.fileName || "photo.jpg");
    if (!restored || restored.size === 0) continue;
    const file: File =
      typeof File !== "undefined" && restored instanceof File
        ? restored
        : (Object.assign(restored, {
            name: raw.fileName || "photo.jpg",
            lastModified: Date.now(),
          }) as File);
    out.push({ ...raw, blob: file });
  }
  return out;
}

// ─── CacheService ─────────────────────────────────────────────────────────────

export class CacheService {
  private db: IDBDatabase | null = null;
  private dbPromise: Promise<IDBDatabase> | null = null;
  private memoryFallback: Map<string, unknown> = new Map();
  private useMemoryOnly = false;
  private maxResultCount: number;
  private maxResultBytes: number;
  private activeResultUrls: Map<string, string> = new Map();
  private inflightResultFetches: Map<string, Promise<boolean>> = new Map();

  constructor(options?: CacheServiceOptions) {
    this.maxResultCount = Math.max(1, options?.maxResultCount ?? DEFAULT_MAX_RESULT_COUNT);
    this.maxResultBytes = Math.max(1024 * 1024, options?.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES);
  }

  private revokeResultUrl(key: string): void {
    const existing = this.activeResultUrls.get(key);
    if (!existing) return;
    this.activeResultUrls.delete(key);
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(existing);
      } catch {
        // ignore
      }
    }
  }

  private revokeAllResultUrls(): void {
    for (const key of [...this.activeResultUrls.keys()]) {
      this.revokeResultUrl(key);
    }
  }

  // ── Open ────────────────────────────────────────────────────────────────────

  private open(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db);
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB not available"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        for (const name of Object.values(STORE)) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath: "key" });
          }
        }
      };

      req.onsuccess = (e) => {
        const db = (e.target as IDBOpenDBRequest).result;
        // Handle unexpected connection close (common on iOS Safari background resume)
        db.onclose = () => {
          if (this.db === db) {
            this.db = null;
            this.dbPromise = null;
          }
        };
        db.onversionchange = () => {
          db.close();
          if (this.db === db) {
            this.db = null;
            this.dbPromise = null;
          }
        };
        this.db = db;
        resolve(db);
      };

      req.onerror = () => reject(req.error);
    });

    return this.dbPromise.catch((e) => {
      // Fall back to in-memory cache so SDK doesn't break
      this.useMemoryOnly = true;
      console.warn("[personalize-sdk] IndexedDB unavailable, using memory cache:", e);
      return null as unknown as IDBDatabase;
    });
  }

  // ── Generic IDB helpers ─────────────────────────────────────────────────────

  private async idbGet<T>(store: string, key: string): Promise<T | null> {
    if (this.useMemoryOnly) {
      return (this.memoryFallback.get(`${store}:${key}`) as T) ?? null;
    }
    const db = await this.open();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => reject(cacheError(`IDB get failed: ${formatIdbError(req.error)}`));
      } catch (e) {
        reject(cacheError(`IDB get failed: ${formatIdbError(e)}`));
      }
    });
  }

  private async idbPut(store: string, record: { key: string; [k: string]: unknown }): Promise<void> {
    if (this.useMemoryOnly) {
      this.memoryFallback.set(`${store}:${record.key}`, record);
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(cacheError(`IDB put failed: ${formatIdbError(err)}`));
      };
      try {
        const tx = db.transaction(store, "readwrite");
        const req = tx.objectStore(store).put(record);
        req.onerror = () => fail(req.error);
        tx.onerror = () => fail(tx.error ?? req.error);
        tx.onabort = () => fail(tx.error ?? req.error ?? new Error("Transaction aborted"));
        // Resolve on tx.oncomplete (not req.onsuccess) so the write is durably committed
        // before the caller navigates away.
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
      } catch (e) {
        fail(e);
      }
    });
  }

  private async idbDelete(store: string, key: string): Promise<void> {
    if (this.useMemoryOnly) {
      this.memoryFallback.delete(`${store}:${key}`);
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(cacheError(`IDB delete failed: ${formatIdbError(err)}`));
      };
      try {
        const tx = db.transaction(store, "readwrite");
        const req = tx.objectStore(store).delete(key);
        req.onerror = () => fail(req.error);
        tx.onerror = () => fail(tx.error ?? req.error);
        tx.onabort = () => fail(tx.error ?? req.error ?? new Error("Transaction aborted"));
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
      } catch (e) {
        fail(e);
      }
    });
  }

  private async idbClearStore(store: string): Promise<void> {
    if (this.useMemoryOnly) {
      for (const k of this.memoryFallback.keys()) {
        if (k.startsWith(`${store}:`)) this.memoryFallback.delete(k);
      }
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(cacheError(`IDB clear failed: ${formatIdbError(err)}`));
      };
      try {
        const tx = db.transaction(store, "readwrite");
        const req = tx.objectStore(store).clear();
        req.onerror = () => fail(req.error);
        tx.onerror = () => fail(tx.error ?? req.error);
        tx.onabort = () => fail(tx.error ?? req.error ?? new Error("Transaction aborted"));
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
      } catch (e) {
        fail(e);
      }
    });
  }

  // ── Selected images ─────────────────────────────────────────────────────────

  selectedKey(orgId: string, profileId: string): string {
    return `${orgId}:${profileId}`;
  }

  async getSelectedImages(orgId: string, profileId: string): Promise<SelectedImageAsset[] | null> {
    const record = await this.idbGet<SelectedImagesRecord>(
      STORE.selected_images,
      this.selectedKey(orgId, profileId),
    );
    if (!record) return null;
    if (Date.now() - record.cachedAt > record.ttlMs) {
      await this.idbDelete(STORE.selected_images, record.key);
      return null;
    }
    return deserializeAssets(record.assets);
  }

  async setSelectedImages(
    orgId: string,
    profileId: string,
    assets: SelectedImageAsset[],
    ttlMs: number,
  ): Promise<void> {
    const serializedAssets = await serializeAssets(assets);
    await this.idbPut(STORE.selected_images, {
      key: this.selectedKey(orgId, profileId),
      assets: serializedAssets,
      cachedAt: Date.now(),
      ttlMs,
    });
  }

  // ── Personalized results (Safari-safe ArrayBuffer bytes + true LRU + Quota retry) ──

  resultKey(orgId: string, userImageHash: string, productImageHash: string, productType: string): string {
    return `${orgId}:${userImageHash}:${productImageHash}:${productType}`;
  }

  private async listResultMeta(): Promise<ResultMeta[]> {
    if (this.useMemoryOnly) {
      const out: ResultMeta[] = [];
      const prefix = `${STORE.personalized_results}:`;
      for (const [k, v] of this.memoryFallback.entries()) {
        if (!k.startsWith(prefix)) continue;
        const r = v as PersonalizedResultRecord;
        out.push({
          key: r.key,
          size: Number(r.size) || (r.bytes ? toBlobPart(r.bytes)?.byteLength ?? 0 : 0),
          cachedAt: Number(r.cachedAt) || 0,
          lastUsedAt: Number(r.lastUsedAt ?? r.cachedAt) || 0,
          ttlMs: Number(r.ttlMs) || 0,
        });
      }
      return out;
    }
    const db = await this.open();
    if (!db) return [];
    return new Promise((resolve, reject) => {
      const list: ResultMeta[] = [];
      try {
        const tx = db.transaction(STORE.personalized_results, "readonly");
        const req = tx.objectStore(STORE.personalized_results).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          const r = cur.value as PersonalizedResultRecord | undefined;
          if (r) {
            list.push({
              key: r.key,
              size: Number(r.size) || (r.bytes ? toBlobPart(r.bytes)?.byteLength ?? 0 : 0),
              cachedAt: Number(r.cachedAt) || 0,
              lastUsedAt: Number(r.lastUsedAt ?? r.cachedAt) || 0,
              ttlMs: Number(r.ttlMs) || 0,
            });
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve(list);
        tx.onerror = () => reject(tx.error ?? req.error);
        tx.onabort = () => reject(tx.error ?? req.error);
      } catch (e) {
        reject(e);
      }
    });
  }

  private planResultEvictions(
    meta: ResultMeta[],
    newKey: string,
    newSize: number,
    now: number,
    extraEvictCount: number,
  ): string[] {
    const evict = new Set<string>();
    const kept: ResultMeta[] = [];
    for (const m of meta) {
      if (m.key === newKey) continue;
      if (m.ttlMs > 0 && now - m.cachedAt > m.ttlMs) {
        evict.add(m.key);
        continue;
      }
      kept.push(m);
    }
    kept.sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    // 1. Enforce max item count (default 200).
    const excessCount = kept.length - Math.max(0, this.maxResultCount - 1);
    for (let i = 0; i < excessCount; i++) evict.add(kept[i].key);

    // 2. Enforce total byte budget (default 75 MB).
    const remaining = kept.filter((m) => !evict.has(m.key));
    let totalBytes = remaining.reduce((sum, m) => sum + m.size, 0) + newSize;
    let idx = 0;
    while (totalBytes > this.maxResultBytes && idx < remaining.length) {
      evict.add(remaining[idx].key);
      totalBytes -= remaining[idx].size;
      idx++;
    }

    // 3. Extra pressure eviction on QuotaExceededError retries.
    let extra = extraEvictCount;
    while (extra > 0 && idx < remaining.length) {
      evict.add(remaining[idx].key);
      idx++;
      extra--;
    }

    return [...evict];
  }

  private async putResultAtomic(record: PersonalizedResultRecord, keysToDelete: string[]): Promise<void> {
    if (this.useMemoryOnly) {
      for (const k of keysToDelete) {
        this.memoryFallback.delete(`${STORE.personalized_results}:${k}`);
        this.revokeResultUrl(k);
      }
      this.memoryFallback.set(`${STORE.personalized_results}:${record.key}`, record);
      this.revokeResultUrl(record.key);
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      try {
        const tx = db.transaction(STORE.personalized_results, "readwrite");
        const st = tx.objectStore(STORE.personalized_results);
        for (const k of keysToDelete) {
          st.delete(k);
          this.revokeResultUrl(k);
        }
        const putReq = st.put(record);
        putReq.onerror = () => fail(putReq.error);
        tx.onerror = () => fail(tx.error ?? putReq.error);
        tx.onabort = () => fail(tx.error ?? putReq.error ?? new Error("Transaction aborted"));
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          this.revokeResultUrl(record.key);
          resolve();
        };
      } catch (e) {
        fail(e);
      }
    });
  }

  async getResult(key: string): Promise<string | null> {
    const record = await this.idbGet<PersonalizedResultRecord>(STORE.personalized_results, key);
    if (!record) return null;
    const now = Date.now();
    if (now - record.cachedAt > record.ttlMs) {
      this.revokeResultUrl(key);
      await this.idbDelete(STORE.personalized_results, key);
      return null;
    }

    const part = record.bytes ? toBlobPart(record.bytes) : null;
    if (part && part.byteLength > 0 && typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      // Touch lastUsedAt asynchronously (throttled to >60s) for true LRU ordering.
      if (now - (record.lastUsedAt ?? record.cachedAt) > 60_000) {
        void this.idbPut(STORE.personalized_results, { ...record, lastUsedAt: now }).catch(() => {});
      }
      const existing = this.activeResultUrls.get(key);
      if (existing) return existing;
      const objUrl = URL.createObjectURL(new Blob([part], { type: record.contentType || "image/jpeg" }));
      this.activeResultUrls.set(key, objUrl);
      return objUrl;
    }

    // URL-only fallback (before bytes finish saving or when CORS wasn't available):
    // never hand back a stale remote URL after the 24h server TTL expires.
    if (!record.imageUrl || record.imageUrl.startsWith("blob:") || now - record.cachedAt > REMOTE_URL_MAX_AGE_MS) {
      await this.idbDelete(STORE.personalized_results, key);
      return null;
    }
    void this.cacheResultBytes(key, record.imageUrl, record.ttlMs);
    return record.imageUrl;
  }

  async setResult(
    key: string,
    imageUrl: string,
    ttlMs: number,
    bytes?: ArrayBuffer,
    contentType?: string,
  ): Promise<void> {
    const now = Date.now();
    const part = bytes ? toBlobPart(bytes) : null;
    const record: PersonalizedResultRecord = {
      key,
      imageUrl: imageUrl.startsWith("blob:") ? "" : imageUrl,
      ...(part && part.byteLength > 0
        ? {
            bytes: part,
            contentType: contentType || "image/jpeg",
            size: part.byteLength,
          }
        : { size: 0 }),
      cachedAt: now,
      lastUsedAt: now,
      ttlMs,
    };

    const newSize = record.size ?? 0;
    for (let attempt = 0; attempt <= 4; attempt++) {
      try {
        const meta = await this.listResultMeta();
        const extra = attempt > 0 ? Math.max(1, Math.ceil(meta.length * 0.25 * attempt)) : 0;
        const toDelete = this.planResultEvictions(meta, key, newSize, now, extra);
        await this.putResultAtomic(record, toDelete);
        return;
      } catch (err) {
        if (isQuotaError(err) && attempt < 4) continue;
        throw cacheError(`IDB setResult failed: ${formatIdbError(err)}`);
      }
    }
  }

  /**
   * Fetch a completed try-on result image and persist its raw ArrayBuffer bytes
   * privately in IndexedDB so returning visits load instantaneously even after
   * the 24-hour server output copy expires. Safe to fire-and-forget.
   */
  cacheResultBytes(key: string, imageUrl: string, ttlMs: number): Promise<boolean> {
    if (!key || !imageUrl || imageUrl.startsWith("blob:") || typeof fetch !== "function") {
      return Promise.resolve(false);
    }
    const existing = this.inflightResultFetches.get(key);
    if (existing) return existing;

    const task = (async (): Promise<boolean> => {
      try {
        const res = await fetch(imageUrl, { mode: "cors" });
        if (!res.ok) return false;
        const contentType = res.headers.get("content-type") || "image/jpeg";
        const buf = await res.arrayBuffer();
        if (!buf || buf.byteLength === 0) return false;
        await this.setResult(key, imageUrl, ttlMs, buf, contentType);
        return true;
      } catch {
        return false;
      } finally {
        this.inflightResultFetches.delete(key);
      }
    })();

    this.inflightResultFetches.set(key, task);
    return task;
  }

  // ── Active jobs (for restoration after page refresh) ────────────────────────

  activeJobKey(orgId: string, resultKey: string): string {
    return `${orgId}:${resultKey}`;
  }

  async getActiveJob(key: string): Promise<{ jobId: string; startedAt: number } | null> {
    const record = await this.idbGet<ActiveJobRecord>(STORE.active_jobs, key);
    if (!record) return null;
    return { jobId: record.jobId, startedAt: record.startedAt };
  }

  async setActiveJob(key: string, jobId: string): Promise<void> {
    await this.idbPut(STORE.active_jobs, { key, jobId, startedAt: Date.now() });
  }

  async clearActiveJob(key: string): Promise<void> {
    await this.idbDelete(STORE.active_jobs, key);
  }

  // ── Profile cache ───────────────────────────────────────────────────────────
  // Persists selected assets (as ArrayBuffer bytes for Safari/iOS WebKit IDB
  // compatibility) + GCS URLs so returning users skip the AI pipeline.

  profileKey(orgId: string): string {
    return `${orgId}:profile`;
  }

  async saveProfile(
    orgId: string,
    assets: SelectedImageAsset[],
    profileUrls: Record<string, string>,
    ttlMs: number,
    scanIndex?: ScanIndexEntry[],
  ): Promise<{ scanIndexSaved: boolean }> {
    const dedupe = new Map<Blob, Promise<SerializedBlob>>();
    const serializedAssets = await serializeAssets(assets, dedupe);

    let serializedScanIndex: StoredScanIndexEntry[] | undefined;
    if (scanIndex && scanIndex.length > 0) {
      try {
        serializedScanIndex = await serializeScanIndex(scanIndex, dedupe);
      } catch (err) {
        console.warn(
          "[personalize-sdk] Failed to serialize scanIndex blobs; saving selected assets without scanIndex:",
          err,
        );
      }
    }

    const baseRecord = {
      key: this.profileKey(orgId),
      assets: serializedAssets,
      profileUrls,
      cachedAt: Date.now(),
      ttlMs,
    };

    if (serializedScanIndex) {
      try {
        await this.idbPut(STORE.selected_images, {
          ...baseRecord,
          scanIndex: serializedScanIndex,
        });
        return { scanIndexSaved: true };
      } catch (err) {
        // Large scanIndex batches (e.g. 25 phone photos) can hit iOS Safari IDB
        // quota. Retry with only the selected profile assets so try-on restore
        // still works across page navigations.
        console.warn(
          "[personalize-sdk] Full profile save (with scanIndex) failed; retrying without scanIndex:",
          err,
        );
      }
    }

    await this.idbPut(STORE.selected_images, baseRecord);
    return { scanIndexSaved: false };
  }

  async loadProfile(
    orgId: string,
  ): Promise<{
    assets: SelectedImageAsset[];
    profileUrls: Record<string, string>;
    scanIndex?: ScanIndexEntry[];
  } | null> {
    const record = await this.idbGet<ProfileRecord>(
      STORE.selected_images,
      this.profileKey(orgId),
    );
    if (!record) return null;
    if (Date.now() - record.cachedAt > record.ttlMs) {
      await this.idbDelete(STORE.selected_images, record.key);
      return null;
    }
    const assets = deserializeAssets(record.assets ?? []);
    if (assets.length === 0) return null;
    return {
      assets,
      profileUrls: record.profileUrls ?? {},
      scanIndex: deserializeScanIndex(record.scanIndex),
    };
  }

  /**
   * Atomically patch GCS URLs into an existing profile record in a single
   * readwrite transaction so concurrent background uploads don't clobber each
   * other and stored ArrayBuffer bytes remain untouched.
   */
  async updateProfileUrls(orgId: string, profileUrls: Record<string, string>): Promise<void> {
    const key = this.profileKey(orgId);
    if (this.useMemoryOnly) {
      const memKey = `${STORE.selected_images}:${key}`;
      const record = this.memoryFallback.get(memKey) as ProfileRecord | undefined;
      if (!record) return;
      this.memoryFallback.set(memKey, {
        ...record,
        profileUrls: { ...record.profileUrls, ...profileUrls },
      });
      return;
    }

    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(cacheError(`IDB updateProfileUrls failed: ${formatIdbError(err)}`));
      };
      try {
        const tx = db.transaction(STORE.selected_images, "readwrite");
        const objectStore = tx.objectStore(STORE.selected_images);
        const getReq = objectStore.get(key);
        getReq.onerror = () => fail(getReq.error);
        getReq.onsuccess = () => {
          const record = getReq.result as ProfileRecord | undefined;
          if (!record) return; // profile was cleared or expired — skip
          try {
            const putReq = objectStore.put({
              ...record,
              profileUrls: { ...record.profileUrls, ...profileUrls },
            });
            putReq.onerror = () => fail(putReq.error);
          } catch (putErr) {
            fail(putErr);
          }
        };
        tx.onerror = () => fail(tx.error ?? getReq.error);
        tx.onabort = () => fail(tx.error ?? getReq.error ?? new Error("Transaction aborted"));
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
      } catch (e) {
        fail(e);
      }
    });
  }

  async clearProfile(orgId: string): Promise<void> {
    await this.idbDelete(STORE.selected_images, this.profileKey(orgId));
  }

  // ── Public clear APIs ───────────────────────────────────────────────────────

  async clearSelection(): Promise<void> {
    await this.idbClearStore(STORE.selected_images);
  }

  async clearPersonalization(): Promise<void> {
    this.revokeAllResultUrls();
    await Promise.all([
      this.idbClearStore(STORE.personalized_results),
      this.idbClearStore(STORE.active_jobs),
    ]);
  }

  async clearAll(): Promise<void> {
    this.revokeAllResultUrls();
    await Promise.all(Object.values(STORE).map((s) => this.idbClearStore(s)));
  }
}
