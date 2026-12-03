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

type PersonalizedResultRecord = {
  key: string;
  imageUrl: string;
  cachedAt: number;
  ttlMs: number;
};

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

  // ── Personalized results ────────────────────────────────────────────────────

  resultKey(orgId: string, userImageHash: string, productImageHash: string, productType: string): string {
    return `${orgId}:${userImageHash}:${productImageHash}:${productType}`;
  }

  async getResult(key: string): Promise<string | null> {
    const record = await this.idbGet<PersonalizedResultRecord>(STORE.personalized_results, key);
    if (!record) return null;
    if (Date.now() - record.cachedAt > record.ttlMs) {
      await this.idbDelete(STORE.personalized_results, key);
      return null;
    }
    return record.imageUrl;
  }

  async setResult(key: string, imageUrl: string, ttlMs: number): Promise<void> {
    await this.idbPut(STORE.personalized_results, {
      key,
      imageUrl,
      cachedAt: Date.now(),
      ttlMs,
    });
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
    await Promise.all([
      this.idbClearStore(STORE.personalized_results),
      this.idbClearStore(STORE.active_jobs),
    ]);
  }

  async clearAll(): Promise<void> {
    await Promise.all(Object.values(STORE).map((s) => this.idbClearStore(s)));
  }
}
