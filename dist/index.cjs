'use strict';

var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/errors.ts
function networkError(message, details) {
  return new exports.SDKError({ code: "NETWORK_ERROR", message, recoverable: true, details });
}
function configError(message, details) {
  return new exports.SDKError({ code: "CONFIG_INVALID", message, recoverable: false, details });
}
function rateLimitedError() {
  return new exports.SDKError({
    code: "RATE_LIMITED_CLIENT",
    message: "Request blocked by client-side rate limit. Please wait before trying again.",
    recoverable: true
  });
}
function jobTimeoutError(attempts) {
  return new exports.SDKError({
    code: "PERSONALIZATION_JOB_TIMEOUT",
    message: `Personalization timed out after ${attempts} polling attempts.`,
    recoverable: true,
    details: { attempts }
  });
}
function jobFailedError(details) {
  return new exports.SDKError({
    code: "PERSONALIZATION_JOB_FAILED",
    message: "Personalization job failed on the server.",
    recoverable: true,
    details
  });
}
function cacheError(message) {
  return new exports.SDKError({ code: "CACHE_ERROR", message, recoverable: true });
}
function normalizeError(e) {
  if (e instanceof exports.SDKError) return e;
  const message = e instanceof Error ? e.message : String(e);
  if (message.toLowerCase().includes("network") || message.toLowerCase().includes("fetch")) {
    return networkError(message);
  }
  return new exports.SDKError({ code: "NETWORK_ERROR", message, recoverable: true });
}
exports.SDKError = void 0;
var init_errors = __esm({
  "src/errors.ts"() {
    exports.SDKError = class extends Error {
      constructor(opts) {
        super(opts.message);
        this.name = "SDKError";
        this.code = opts.code;
        this.recoverable = opts.recoverable;
        this.details = opts.details;
      }
      toJSON() {
        return {
          code: this.code,
          message: this.message,
          recoverable: this.recoverable,
          details: this.details
        };
      }
    };
  }
});

// src/api-client.ts
var api_client_exports = {};
__export(api_client_exports, {
  ApiClient: () => ApiClient,
  ENDPOINTS: () => ENDPOINTS
});
var ENDPOINTS, ApiClient;
var init_api_client = __esm({
  "src/api-client.ts"() {
    init_errors();
    ENDPOINTS = {
      // Try-on (person + furniture) — proxied to HP POST /api/tryon/submit + GET /api/tryon/status/:id (SSE)
      submit: "/submit",
      status: "/status",
      // Shared utilities (proxied to HP)
      uploadImage: "/api/uploads/user-image",
      profileSelect: "/api/profile/select",
      roomSelect: "/api/room/select"
    };
    ApiClient = class {
      constructor(auth) {
        this.auth = auth;
      }
      // ── POST (multipart or JSON) ────────────────────────────────────────────────
      async post(path, body) {
        const headers = await this.auth.getHeaders();
        const baseUrl = this.auth.getProxyUrl();
        const isFormData = body instanceof FormData;
        let res;
        try {
          res = await fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: isFormData ? headers : { ...headers, "content-type": "application/json" },
            body: isFormData ? body : JSON.stringify(body)
          });
        } catch (e) {
          throw networkError(`POST ${path} failed: ${normalizeError(e).message}`);
        }
        return this.parseResponse(res, path);
      }
      // ── GET ─────────────────────────────────────────────────────────────────────
      async get(path) {
        const headers = await this.auth.getHeaders();
        const baseUrl = this.auth.getProxyUrl();
        let res;
        try {
          res = await fetch(`${baseUrl}${path}`, {
            method: "GET",
            headers: { ...headers, accept: "application/json" }
          });
        } catch (e) {
          throw networkError(`GET ${path} failed: ${normalizeError(e).message}`);
        }
        return this.parseResponse(res, path);
      }
      // ── Binary GET (signed in) ──────────────────────────────────────────────────
      // 10 Dec 2026: a finished try-on image is fetched through the token server, saved on the device, and then the server deletes
      // its copy. Resolves null on any failure (the caller falls back to the plain result link).
      async getBytes(path) {
        try {
          const headers = await this.auth.getHeaders();
          const res = await fetch(`${this.auth.getProxyUrl()}${path}`, { headers, cache: "no-store" });
          if (!res.ok) return null;
          const bytes = await res.arrayBuffer();
          if (!bytes || bytes.byteLength === 0) return null;
          return { bytes, contentType: res.headers.get("content-type") || "image/jpeg" };
        } catch {
          return null;
        }
      }
      // ── SSE stream ──────────────────────────────────────────────────────────────
      /**
       * Opens a Server-Sent Events stream and calls onEvent for each parsed data line.
       * Resolves when the stream closes (job reaches terminal state).
       * Rejects on network error or abort.
       */
      async stream(path, onEvent, signal) {
        const headers = await this.auth.getHeaders();
        const baseUrl = this.auth.getProxyUrl();
        let res;
        try {
          res = await fetch(`${baseUrl}${path}`, { headers, signal });
        } catch (e) {
          if (e.name === "AbortError") throw e;
          throw networkError(`SSE ${path} failed: ${normalizeError(e).message}`);
        }
        if (!res.ok) {
          throw new exports.SDKError({
            code: "NETWORK_ERROR",
            message: `SSE ${path} returned HTTP ${res.status}`,
            recoverable: true
          });
        }
        if (!res.body) {
          throw networkError(`SSE ${path}: no response body`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            const lines = text.split("\n");
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith("data:")) continue;
              const raw = trimmed.slice(5).trim();
              if (!raw || raw === "[DONE]") continue;
              try {
                const parsed = JSON.parse(raw);
                onEvent(parsed);
              } catch {
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      // ── Profile image upload ─────────────────────────────────────────────────────
      /**
       * Upload a user profile image to GCS via Gennoctua's upload endpoint.
       * Returns the permanent public GCS URL.
       * profileKey is used for GCS path organisation (e.g. the asset hash).
       */
      async uploadUserImage(blob, _profileKey) {
        const headers = await this.auth.getHeaders();
        const form = new FormData();
        form.append("file", blob, "profile.jpg");
        const url = `${this.auth.getProxyUrl()}${ENDPOINTS.uploadImage}`;
        let res;
        try {
          res = await fetch(url, { method: "POST", headers, body: form });
        } catch (e) {
          throw networkError(`Profile upload failed: ${normalizeError(e).message}`);
        }
        const data = await this.parseResponse(res, ENDPOINTS.uploadImage);
        const gcsUrl = typeof data.gcs_url === "string" ? data.gcs_url : null;
        if (!gcsUrl) throw networkError("Upload endpoint did not return gcs_url");
        return gcsUrl;
      }
      // ── LLM room refinement ─────────────────────────────────────────────────────
      /**
       * Send top-5 room candidates per room type to the Gennoctua LLM room selector.
       * Returns which candidate ID was chosen per room type.
       * Silently falls back if endpoint is unavailable.
       */
      async selectRoomsWithLLM(payload) {
        const headers = await this.auth.getHeaders();
        const url = `${this.auth.getProxyUrl()}${ENDPOINTS.roomSelect}`;
        let res;
        try {
          res = await fetch(url, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload)
          });
        } catch (e) {
          throw networkError(`LLM room select failed: ${normalizeError(e).message}`);
        }
        return await this.parseResponse(res, ENDPOINTS.roomSelect);
      }
      // ── LLM profile refinement ───────────────────────────────────────────────────
      /**
       * Send top-5 candidates per category to the Gennoctua LLM profile selector.
       * Returns which candidate ID was chosen per category, plus full scoring.
       * Silently falls back if endpoint is unavailable.
       */
      async selectProfilesWithLLM(payload) {
        const headers = await this.auth.getHeaders();
        const url = `${this.auth.getProxyUrl()}${ENDPOINTS.profileSelect}`;
        let res;
        try {
          res = await fetch(url, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload)
          });
        } catch (e) {
          throw networkError(`LLM profile select failed: ${normalizeError(e).message}`);
        }
        return await this.parseResponse(res, ENDPOINTS.profileSelect);
      }
      // ── Response parser ─────────────────────────────────────────────────────────
      async parseResponse(res, path) {
        if (res.status === 401 || res.status === 403) {
          throw new exports.SDKError({
            code: "AUTH_INVALID",
            message: `Auth rejected by server (HTTP ${res.status}) at ${path}`,
            recoverable: false
          });
        }
        if (res.status === 429) {
          throw new exports.SDKError({
            code: "RATE_LIMITED_SERVER",
            message: "Server rate limit exceeded. Please slow down.",
            recoverable: true
          });
        }
        if (!res.ok) {
          let detail = "";
          try {
            detail = await res.text();
          } catch {
          }
          throw networkError(`HTTP ${res.status} at ${path}`, { body: detail });
        }
        try {
          return await res.json();
        } catch {
          throw networkError(`Invalid JSON response from ${path}`);
        }
      }
    };
  }
});

// src/config.ts
init_errors();
var DEFAULT_MAX_IMAGES = 80;
var DEFAULT_POLL_INTERVAL_MS = 1500;
var DEFAULT_POLL_MAX_ATTEMPTS = 120;
var DEFAULT_SLOW_THRESHOLD_MS = 15e3;
var DEFAULT_RESULT_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
var DEFAULT_SELECTION_TTL_MS = 30 * 24 * 60 * 60 * 1e3;
var DEFAULT_MAX_RESULT_COUNT = 200;
var DEFAULT_MAX_RESULT_BYTES = 75 * 1024 * 1024;
var DEFAULT_ACTIVE_JOB_MAX_AGE_MS = 5 * 60 * 1e3;
function resolveConfig(config) {
  validateConfig(config);
  return {
    auth: config.auth,
    personalizationMode: resolvePersonalizationMode(config.personalizationMode),
    product: {
      detectFromStructuredData: true,
      detectFromDom: true,
      ...config.product
    },
    cache: {
      resultTtlMs: config.cache?.resultTtlMs ?? DEFAULT_RESULT_TTL_MS,
      selectionTtlMs: config.cache?.selectionTtlMs ?? DEFAULT_SELECTION_TTL_MS,
      maxResultCount: config.cache?.maxResultCount ?? DEFAULT_MAX_RESULT_COUNT,
      maxResultBytes: config.cache?.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES,
      restoreActiveJobs: config.cache?.restoreActiveJobs ?? true,
      activeJobMaxAgeMs: config.cache?.activeJobMaxAgeMs ?? DEFAULT_ACTIVE_JOB_MAX_AGE_MS
    },
    rateLimit: {
      personalization: {
        enabled: true,
        cooldownMs: 1e4,
        maxPerSession: 20,
        maxPerProduct: 3,
        singleFlight: true,
        ...config.rateLimit?.personalization
      },
      tagging: {
        enabled: true,
        cooldownMs: 5e3,
        maxPerSession: 5,
        ...config.rateLimit?.tagging
      }
    },
    analytics: {
      enabled: true,
      ...config.analytics
    },
    debug: config.debug ?? false,
    maxImages: config.maxImages ?? DEFAULT_MAX_IMAGES,
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    pollMaxAttempts: config.pollMaxAttempts ?? DEFAULT_POLL_MAX_ATTEMPTS,
    slowThresholdMs: config.slowThresholdMs ?? DEFAULT_SLOW_THRESHOLD_MS
  };
}
function resolvePersonalizationMode(mode) {
  if (!mode) return ["all"];
  if (Array.isArray(mode)) return mode.length > 0 ? mode : ["all"];
  return [mode];
}
function validateConfig(config) {
  if (!config) {
    throw configError("SDK config is required.");
  }
  if (!config.auth) {
    throw configError("auth config is required.");
  }
  if ("proxyUrl" in config.auth) {
    if (!config.auth.proxyUrl?.trim()) {
      throw configError("auth.proxyUrl is required.");
    }
    if (typeof config.auth.getToken !== "function") {
      throw configError("auth.getToken must be a function that returns a session token.");
    }
    return;
  }
  if ("publicKey" in config.auth) {
    if (!config.auth.publicKey?.trim()) {
      throw configError("auth.publicKey is required.");
    }
    return;
  }
  throw configError("auth must have either proxyUrl+getToken (full-stack) or publicKey (frontend-only).");
}
function getOrgId(config) {
  const auth = config.auth;
  if ("proxyUrl" in auth) {
    try {
      const url = new URL(auth.proxyUrl);
      return url.hostname.replace(/\./g, "_").slice(0, 32);
    } catch {
      return auth.proxyUrl.slice(0, 32).replace(/[^a-zA-Z0-9]/g, "_");
    }
  }
  const key = auth.publicKey;
  const idx = key.indexOf("_pk_");
  return idx !== -1 ? key.slice(idx + 4, idx + 20) : key.slice(0, 16);
}

// src/auth.ts
var DEFAULT_GENNOCTUA_URL = "https://token.gennoctua.com";
var TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1e3;
var AuthService = class {
  constructor(config) {
    // PublicKey mode — cached token state
    this.cachedToken = null;
    this.tokenExpiresAt = 0;
    this.config = config;
  }
  async getHeaders() {
    const token = await this.resolveToken();
    return {
      "Authorization": `Bearer ${token}`,
      "X-SDK-Version": "0.3.7"
    };
  }
  getProxyUrl() {
    const auth = this.config.auth;
    if ("proxyUrl" in auth) {
      return auth.proxyUrl;
    }
    return (auth.gennoctuaUrl ?? DEFAULT_GENNOCTUA_URL) + "/api/tryon";
  }
  // ── Token resolution ────────────────────────────────────────────────────────
  async resolveToken() {
    const auth = this.config.auth;
    if ("getToken" in auth) {
      return await auth.getToken();
    }
    return this.getPublicKeyToken(auth.publicKey, auth.gennoctuaUrl ?? DEFAULT_GENNOCTUA_URL);
  }
  async getPublicKeyToken(publicKey, gennoctuaUrl) {
    if (this.cachedToken && Date.now() < this.tokenExpiresAt - TOKEN_REFRESH_BUFFER_MS) {
      return this.cachedToken;
    }
    const res = await fetch(`${gennoctuaUrl}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey })
    });
    if (!res.ok) {
      throw new Error(`Failed to get token from Gennoctua: HTTP ${res.status}`);
    }
    const data = await res.json();
    this.cachedToken = data.token;
    this.tokenExpiresAt = Date.now() + data.expiresIn * 1e3;
    return this.cachedToken;
  }
};

// src/sdk.ts
init_api_client();

// src/cache.ts
init_errors();
var DB_NAME = "gennoctua_personalize_v1";
var DB_VERSION = 1;
var STORE = {
  selected_images: "selected_images",
  personalized_results: "personalized_results",
  active_jobs: "active_jobs",
  sdk_metadata: "sdk_metadata"
};
var DEFAULT_MAX_RESULT_COUNT2 = 200;
var DEFAULT_MAX_RESULT_BYTES2 = 75 * 1024 * 1024;
var REMOTE_URL_MAX_AGE_MS = 2 * 60 * 1e3;
function isQuotaError(err) {
  if (!err) return false;
  const name = typeof err === "object" && "name" in err ? String(err.name ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" || /quota/i.test(msg);
}
function formatIdbError(err) {
  if (err instanceof Error) {
    return err.name && err.name !== "Error" ? `${err.name}: ${err.message}` : err.message;
  }
  return String(err ?? "unknown error");
}
function toBlobPart(bytes) {
  if (bytes instanceof ArrayBuffer || Object.prototype.toString.call(bytes) === "[object ArrayBuffer]") {
    return bytes;
  }
  if (ArrayBuffer.isView(bytes)) {
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
  }
  return null;
}
function isSerializedBlob(value) {
  if (!value || typeof value !== "object") return false;
  const v = value;
  return v.__serializedBlob === true && toBlobPart(v.bytes) !== null;
}
async function blobToArrayBuffer(blob) {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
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
async function serializeBlob(blob, dedupe) {
  if (isSerializedBlob(blob)) return blob;
  if (dedupe) {
    const existing = dedupe.get(blob);
    if (existing) return existing;
  }
  const promise = (async () => {
    const bytes = await blobToArrayBuffer(blob);
    const serialized = {
      __serializedBlob: true,
      bytes,
      type: blob.type || "image/jpeg"
    };
    const maybeFile = blob;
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
function deserializeBlob(value, fallbackName) {
  if (isSerializedBlob(value)) {
    const part = toBlobPart(value.bytes);
    if (!part) return null;
    const type = value.type || "image/jpeg";
    const name = value.name || fallbackName;
    if (name && typeof File !== "undefined") {
      try {
        return new File([part], name, {
          type,
          lastModified: typeof value.lastModified === "number" ? value.lastModified : Date.now()
        });
      } catch {
      }
    }
    return new Blob([part], { type });
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return value;
  }
  return null;
}
async function serializeAssets(assets, dedupe) {
  return Promise.all(
    assets.map(async (asset) => ({
      ...asset,
      blob: await serializeBlob(asset.blob, dedupe)
    }))
  );
}
function deserializeAssets(rawAssets) {
  const out = [];
  for (const raw of rawAssets) {
    if (!raw) continue;
    const blob = deserializeBlob(raw.blob);
    if (!blob || blob.size === 0) continue;
    out.push({ ...raw, blob });
  }
  return out;
}
async function serializeScanIndex(scanIndex, dedupe) {
  return Promise.all(
    scanIndex.map(async (entry) => ({
      ...entry,
      blob: await serializeBlob(entry.blob, dedupe)
    }))
  );
}
function deserializeScanIndex(rawEntries) {
  if (!rawEntries) return void 0;
  const out = [];
  for (const raw of rawEntries) {
    if (!raw) continue;
    const restored = deserializeBlob(raw.blob, raw.fileName || "photo.jpg");
    if (!restored || restored.size === 0) continue;
    const file = typeof File !== "undefined" && restored instanceof File ? restored : Object.assign(restored, {
      name: raw.fileName || "photo.jpg",
      lastModified: Date.now()
    });
    out.push({ ...raw, blob: file });
  }
  return out;
}
var CacheService = class {
  constructor(options) {
    this.db = null;
    this.dbPromise = null;
    this.memoryFallback = /* @__PURE__ */ new Map();
    this.useMemoryOnly = false;
    this.activeResultUrls = /* @__PURE__ */ new Map();
    this.inflightResultFetches = /* @__PURE__ */ new Map();
    this.maxResultCount = Math.max(1, options?.maxResultCount ?? DEFAULT_MAX_RESULT_COUNT2);
    this.maxResultBytes = Math.max(1024 * 1024, options?.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES2);
  }
  revokeResultUrl(key) {
    const existing = this.activeResultUrls.get(key);
    if (!existing) return;
    this.activeResultUrls.delete(key);
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(existing);
      } catch {
      }
    }
  }
  revokeAllResultUrls() {
    for (const key of [...this.activeResultUrls.keys()]) {
      this.revokeResultUrl(key);
    }
  }
  // ── Open ────────────────────────────────────────────────────────────────────
  open() {
    if (this.db) return Promise.resolve(this.db);
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB not available"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        for (const name of Object.values(STORE)) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, { keyPath: "key" });
          }
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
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
      this.useMemoryOnly = true;
      console.warn("[personalize-sdk] IndexedDB unavailable, using memory cache:", e);
      return null;
    });
  }
  // ── Generic IDB helpers ─────────────────────────────────────────────────────
  async idbGet(store, key) {
    if (this.useMemoryOnly) {
      return this.memoryFallback.get(`${store}:${key}`) ?? null;
    }
    const db = await this.open();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      try {
        const tx = db.transaction(store, "readonly");
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(cacheError(`IDB get failed: ${formatIdbError(req.error)}`));
      } catch (e) {
        reject(cacheError(`IDB get failed: ${formatIdbError(e)}`));
      }
    });
  }
  async idbPut(store, record) {
    if (this.useMemoryOnly) {
      this.memoryFallback.set(`${store}:${record.key}`, record);
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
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
  async idbDelete(store, key) {
    if (this.useMemoryOnly) {
      this.memoryFallback.delete(`${store}:${key}`);
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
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
  async idbClearStore(store) {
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
      const fail = (err) => {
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
  selectedKey(orgId, profileId) {
    return `${orgId}:${profileId}`;
  }
  async getSelectedImages(orgId, profileId) {
    const record = await this.idbGet(
      STORE.selected_images,
      this.selectedKey(orgId, profileId)
    );
    if (!record) return null;
    if (Date.now() - record.cachedAt > record.ttlMs) {
      await this.idbDelete(STORE.selected_images, record.key);
      return null;
    }
    return deserializeAssets(record.assets);
  }
  async setSelectedImages(orgId, profileId, assets, ttlMs) {
    const serializedAssets = await serializeAssets(assets);
    await this.idbPut(STORE.selected_images, {
      key: this.selectedKey(orgId, profileId),
      assets: serializedAssets,
      cachedAt: Date.now(),
      ttlMs
    });
  }
  // ── Personalized results (Safari-safe ArrayBuffer bytes + true LRU + Quota retry) ──
  resultKey(orgId, userImageHash, productImageHash, productType) {
    return `${orgId}:${userImageHash}:${productImageHash}:${productType}`;
  }
  async listResultMeta() {
    if (this.useMemoryOnly) {
      const out = [];
      const prefix = `${STORE.personalized_results}:`;
      for (const [k, v] of this.memoryFallback.entries()) {
        if (!k.startsWith(prefix)) continue;
        const r = v;
        out.push({
          key: r.key,
          size: Number(r.size) || (r.bytes ? toBlobPart(r.bytes)?.byteLength ?? 0 : 0),
          cachedAt: Number(r.cachedAt) || 0,
          lastUsedAt: Number(r.lastUsedAt ?? r.cachedAt) || 0,
          ttlMs: Number(r.ttlMs) || 0
        });
      }
      return out;
    }
    const db = await this.open();
    if (!db) return [];
    return new Promise((resolve, reject) => {
      const list = [];
      try {
        const tx = db.transaction(STORE.personalized_results, "readonly");
        const req = tx.objectStore(STORE.personalized_results).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          const r = cur.value;
          if (r) {
            list.push({
              key: r.key,
              size: Number(r.size) || (r.bytes ? toBlobPart(r.bytes)?.byteLength ?? 0 : 0),
              cachedAt: Number(r.cachedAt) || 0,
              lastUsedAt: Number(r.lastUsedAt ?? r.cachedAt) || 0,
              ttlMs: Number(r.ttlMs) || 0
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
  planResultEvictions(meta, newKey, newSize, now, extraEvictCount) {
    const evict = /* @__PURE__ */ new Set();
    const kept = [];
    for (const m of meta) {
      if (m.key === newKey) continue;
      if (m.ttlMs > 0 && now - m.cachedAt > m.ttlMs) {
        evict.add(m.key);
        continue;
      }
      kept.push(m);
    }
    kept.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const excessCount = kept.length - Math.max(0, this.maxResultCount - 1);
    for (let i = 0; i < excessCount; i++) evict.add(kept[i].key);
    const remaining = kept.filter((m) => !evict.has(m.key));
    let totalBytes = remaining.reduce((sum, m) => sum + m.size, 0) + newSize;
    let idx = 0;
    while (totalBytes > this.maxResultBytes && idx < remaining.length) {
      evict.add(remaining[idx].key);
      totalBytes -= remaining[idx].size;
      idx++;
    }
    let extra = extraEvictCount;
    while (extra > 0 && idx < remaining.length) {
      evict.add(remaining[idx].key);
      idx++;
      extra--;
    }
    return [...evict];
  }
  async putResultAtomic(record, keysToDelete) {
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
      const fail = (err) => {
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
  async getResult(key) {
    const record = await this.idbGet(STORE.personalized_results, key);
    if (!record) return null;
    const now = Date.now();
    if (now - record.cachedAt > record.ttlMs) {
      this.revokeResultUrl(key);
      await this.idbDelete(STORE.personalized_results, key);
      return null;
    }
    const part = record.bytes ? toBlobPart(record.bytes) : null;
    if (part && part.byteLength > 0 && typeof Blob !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      if (now - (record.lastUsedAt ?? record.cachedAt) > 6e4) {
        void this.idbPut(STORE.personalized_results, { ...record, lastUsedAt: now }).catch(() => {
        });
      }
      const existing = this.activeResultUrls.get(key);
      if (existing) return existing;
      const objUrl = URL.createObjectURL(new Blob([part], { type: record.contentType || "image/jpeg" }));
      this.activeResultUrls.set(key, objUrl);
      return objUrl;
    }
    if (!record.imageUrl || record.imageUrl.startsWith("blob:") || now - record.cachedAt > REMOTE_URL_MAX_AGE_MS) {
      await this.idbDelete(STORE.personalized_results, key);
      return null;
    }
    void this.cacheResultBytes(key, record.imageUrl, record.ttlMs);
    return record.imageUrl;
  }
  async setResult(key, imageUrl, ttlMs, bytes, contentType) {
    const now = Date.now();
    const part = bytes ? toBlobPart(bytes) : null;
    const record = {
      key,
      imageUrl: imageUrl.startsWith("blob:") ? "" : imageUrl,
      ...part && part.byteLength > 0 ? {
        bytes: part,
        contentType: contentType || "image/jpeg",
        size: part.byteLength
      } : { size: 0 },
      cachedAt: now,
      lastUsedAt: now,
      ttlMs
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
  cacheResultBytes(key, imageUrl, ttlMs) {
    if (!key || !imageUrl || imageUrl.startsWith("blob:") || typeof fetch !== "function") {
      return Promise.resolve(false);
    }
    const existing = this.inflightResultFetches.get(key);
    if (existing) return existing;
    const task = (async () => {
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
  activeJobKey(orgId, resultKey) {
    return `${orgId}:${resultKey}`;
  }
  async getActiveJob(key) {
    const record = await this.idbGet(STORE.active_jobs, key);
    if (!record) return null;
    return { jobId: record.jobId, startedAt: record.startedAt };
  }
  async setActiveJob(key, jobId) {
    await this.idbPut(STORE.active_jobs, { key, jobId, startedAt: Date.now() });
  }
  async clearActiveJob(key) {
    await this.idbDelete(STORE.active_jobs, key);
  }
  // ── Profile cache ───────────────────────────────────────────────────────────
  // Persists selected assets (as ArrayBuffer bytes for Safari/iOS WebKit IDB
  // compatibility) + GCS URLs so returning users skip the AI pipeline.
  profileKey(orgId) {
    return `${orgId}:profile`;
  }
  async saveProfile(orgId, assets, profileUrls, ttlMs, scanIndex) {
    const dedupe = /* @__PURE__ */ new Map();
    const serializedAssets = await serializeAssets(assets, dedupe);
    let serializedScanIndex;
    if (scanIndex && scanIndex.length > 0) {
      try {
        serializedScanIndex = await serializeScanIndex(scanIndex, dedupe);
      } catch (err) {
        console.warn(
          "[personalize-sdk] Failed to serialize scanIndex blobs; saving selected assets without scanIndex:",
          err
        );
      }
    }
    const baseRecord = {
      key: this.profileKey(orgId),
      assets: serializedAssets,
      profileUrls,
      cachedAt: Date.now(),
      ttlMs
    };
    if (serializedScanIndex) {
      try {
        await this.idbPut(STORE.selected_images, {
          ...baseRecord,
          scanIndex: serializedScanIndex
        });
        return { scanIndexSaved: true };
      } catch (err) {
        console.warn(
          "[personalize-sdk] Full profile save (with scanIndex) failed; retrying without scanIndex:",
          err
        );
      }
    }
    await this.idbPut(STORE.selected_images, baseRecord);
    return { scanIndexSaved: false };
  }
  async loadProfile(orgId) {
    const record = await this.idbGet(
      STORE.selected_images,
      this.profileKey(orgId)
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
      scanIndex: deserializeScanIndex(record.scanIndex)
    };
  }
  /**
   * Atomically patch GCS URLs into an existing profile record in a single
   * readwrite transaction so concurrent background uploads don't clobber each
   * other and stored ArrayBuffer bytes remain untouched.
   */
  async updateProfileUrls(orgId, profileUrls) {
    const key = this.profileKey(orgId);
    if (this.useMemoryOnly) {
      const memKey = `${STORE.selected_images}:${key}`;
      const record = this.memoryFallback.get(memKey);
      if (!record) return;
      this.memoryFallback.set(memKey, {
        ...record,
        profileUrls: { ...record.profileUrls, ...profileUrls }
      });
      return;
    }
    const db = await this.open();
    if (!db) return;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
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
          const record = getReq.result;
          if (!record) return;
          try {
            const putReq = objectStore.put({
              ...record,
              profileUrls: { ...record.profileUrls, ...profileUrls }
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
  async clearProfile(orgId) {
    await this.idbDelete(STORE.selected_images, this.profileKey(orgId));
  }
  // ── Public clear APIs ───────────────────────────────────────────────────────
  async clearSelection() {
    await this.idbClearStore(STORE.selected_images);
  }
  async clearPersonalization() {
    this.revokeAllResultUrls();
    await Promise.all([
      this.idbClearStore(STORE.personalized_results),
      this.idbClearStore(STORE.active_jobs)
    ]);
  }
  async clearAll() {
    this.revokeAllResultUrls();
    await Promise.all(Object.values(STORE).map((s) => this.idbClearStore(s)));
  }
};

// src/rate-limit.ts
init_errors();
var RateLimitService = class {
  constructor(config) {
    // Per-session counters
    this.personalizationSessionCount = 0;
    this.taggingSessionCount = 0;
    // Per-product counters
    this.personalizationPerProduct = /* @__PURE__ */ new Map();
    // Cooldown tracking
    this.lastPersonalizationAt = 0;
    this.lastTaggingAt = 0;
    // In-flight single-flight registry: productKey → Promise
    this.inFlightPersonalizations = /* @__PURE__ */ new Map();
    this.config = config;
  }
  // ── Personalization ─────────────────────────────────────────────────────────
  checkPersonalization(productKey) {
    const cfg = this.config.personalization;
    if (!cfg?.enabled) return;
    const now = Date.now();
    if (cfg.cooldownMs && now - this.lastPersonalizationAt < cfg.cooldownMs) {
      throw rateLimitedError();
    }
    if (cfg.maxPerSession && this.personalizationSessionCount >= cfg.maxPerSession) {
      throw rateLimitedError();
    }
    const productCount = this.personalizationPerProduct.get(productKey) ?? 0;
    if (cfg.maxPerProduct && productCount >= cfg.maxPerProduct) {
      throw rateLimitedError();
    }
  }
  recordPersonalization(productKey) {
    this.lastPersonalizationAt = Date.now();
    this.personalizationSessionCount++;
    this.personalizationPerProduct.set(
      productKey,
      (this.personalizationPerProduct.get(productKey) ?? 0) + 1
    );
  }
  /**
   * Single-flight: if a personalization for productKey is already in progress,
   * return the same promise instead of creating a new request.
   */
  getInFlight(productKey) {
    return this.inFlightPersonalizations.get(productKey) ?? null;
  }
  registerInFlight(productKey, promise) {
    this.inFlightPersonalizations.set(productKey, promise);
    promise.finally(() => {
      this.inFlightPersonalizations.delete(productKey);
    });
    return promise;
  }
  // ── Tagging ─────────────────────────────────────────────────────────────────
  checkTagging() {
    const cfg = this.config.tagging;
    if (!cfg?.enabled) return;
    const now = Date.now();
    if (cfg.cooldownMs && now - this.lastTaggingAt < cfg.cooldownMs) {
      throw rateLimitedError();
    }
    if (cfg.maxPerSession && this.taggingSessionCount >= cfg.maxPerSession) {
      throw rateLimitedError();
    }
  }
  recordTagging() {
    this.lastTaggingAt = Date.now();
    this.taggingSessionCount++;
  }
  // ── Reset ────────────────────────────────────────────────────────────────────
  reset() {
    this.personalizationSessionCount = 0;
    this.taggingSessionCount = 0;
    this.personalizationPerProduct.clear();
    this.lastPersonalizationAt = 0;
    this.lastTaggingAt = 0;
    this.inFlightPersonalizations.clear();
  }
};

// src/analytics.ts
var AnalyticsService = class {
  constructor(config, orgId, sessionId) {
    this.config = config;
    this.orgId = orgId;
    this.sessionId = sessionId;
    this.anonymousUserId = getOrCreateAnonymousId();
  }
  emit(eventName, extra) {
    if (!this.config.enabled) return;
    const event = {
      eventName,
      orgId: this.orgId,
      sessionId: this.sessionId,
      anonymousUserId: this.anonymousUserId,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      ...extra
    };
    try {
      this.config.onEvent?.(event);
    } catch (e) {
      console.warn("[personalize-sdk] onEvent callback threw:", e);
    }
  }
  // Convenience wrappers for common events
  uploadStarted(fileCount) {
    this.emit("upload_started", { metadata: { fileCount } });
  }
  uploadCompleted(fileCount, validCount) {
    this.emit("upload_completed", { metadata: { fileCount, validCount } });
  }
  selectionCompleted(totalUploaded, totalSelected, categories) {
    this.emit("selection_completed", {
      metadata: { totalUploaded, totalSelected, categories }
    });
  }
  personalizationRequested(productImageUrl, productType) {
    this.emit("personalization_requested", {
      product: { productType, pageUrl: typeof window !== "undefined" ? window.location.href : void 0 },
      metadata: { productImageUrl }
    });
  }
  personalizationCacheHit(jobId, productType) {
    this.emit("personalization_cache_hit", {
      product: { productType },
      personalization: { jobId, cacheHit: true, status: "completed" }
    });
  }
  personalizationJobCreated(jobId) {
    this.emit("personalization_job_created", {
      personalization: { jobId, status: "queued" }
    });
  }
  personalizationCompleted(jobId, productType, cacheHit) {
    this.emit("personalization_completed", {
      product: { productType },
      personalization: { jobId, cacheHit, status: "completed" }
    });
  }
  personalizationFailed(error, code) {
    this.emit("personalization_failed", { metadata: { error, code } });
  }
  rateLimitedClient() {
    this.emit("personalization_rate_limited_client");
  }
  viewChanged(mode) {
    this.emit(mode === "personalized" ? "personalized_viewed" : "original_viewed_after_personalization");
  }
};
function getOrCreateAnonymousId() {
  const KEY = "gennoctua_anon_id";
  try {
    const existing = localStorage.getItem(KEY);
    if (existing) return existing;
    const id = `anon_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    return `anon_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }
}

// src/event-bus.ts
var EventBus = class {
  constructor() {
    this.listeners = {};
  }
  on(event, handler) {
    if (!this.listeners[event]) {
      this.listeners[event] = [];
    }
    this.listeners[event].push(handler);
    return () => this.off(event, handler);
  }
  off(event, handler) {
    const arr = this.listeners[event];
    if (!arr) return;
    const idx = arr.indexOf(handler);
    if (idx !== -1) arr.splice(idx, 1);
  }
  emit(event, payload) {
    const arr = this.listeners[event];
    if (!arr) return;
    for (const handler of [...arr]) {
      try {
        handler(payload);
      } catch (e) {
        console.error(`[personalize-sdk] Unhandled error in "${event}" listener:`, e);
      }
    }
  }
  removeAll() {
    this.listeners = {};
  }
};

// src/debug.ts
var DebugService = class {
  constructor(enabled) {
    this.state = {
      product: { context: null, imageSource: null, typeSource: null },
      selection: { summary: null, availableCategories: [], missingRequiredCategory: null },
      eligibility: null,
      personalization: { state: "idle", activeJobId: null, cacheKey: null, lastError: null },
      view: { mode: "original" },
      rateLimit: { personalizationSessionCount: 0, lastPersonalizationAt: null }
    };
    this.enabled = enabled;
  }
  getState() {
    return structuredClone(this.state);
  }
  setProductContext(ctx) {
    this.state.product.context = ctx;
    this.state.product.imageSource = ctx?.image.source ?? null;
    this.state.product.typeSource = ctx?.productTypeSource ?? null;
    if (this.enabled) {
      console.info("[personalize-sdk:debug] product_context", ctx);
    }
  }
  setSelectionSummary(summary, missingRequired) {
    this.state.selection.summary = summary;
    this.state.selection.availableCategories = summary?.availableCategories ?? [];
    this.state.selection.missingRequiredCategory = missingRequired;
    if (this.enabled) {
      console.info("[personalize-sdk:debug] selection_summary", summary);
    }
  }
  setEligibility(result) {
    this.state.eligibility = result;
    if (this.enabled) {
      console.info("[personalize-sdk:debug] eligibility", result);
    }
  }
  setPersonalizationState(state, jobId, error) {
    this.state.personalization.state = state;
    if (jobId !== void 0) this.state.personalization.activeJobId = jobId;
    if (error !== void 0) this.state.personalization.lastError = error;
    if (this.enabled) {
      console.info(`[personalize-sdk:debug] personalization_state=${state}`, { jobId, error });
    }
  }
  setViewMode(mode) {
    this.state.view.mode = mode;
    if (this.enabled) {
      console.info(`[personalize-sdk:debug] view_mode=${mode}`);
    }
  }
  log(label, data) {
    if (!this.enabled) return;
    console.info(`[personalize-sdk:debug] ${label}`, data ?? "");
  }
};

// src/product-context.ts
init_errors();
var ProductContextService = class {
  constructor(config, api) {
    this.config = config;
    this.api = api;
  }
  async getContext(overrides) {
    const image = await this.resolveProductImage(overrides?.imageUrl);
    if (!image) {
      throw new exports.SDKError({
        code: "PRODUCT_CONTEXT_NOT_FOUND",
        message: "Could not resolve a product image. Configure product.imageSelector or pass imageUrl directly.",
        recoverable: false
      });
    }
    let { productType, source: typeSource } = this.resolveProductTypeLocal(overrides?.productType);
    if (!productType) {
      const title = overrides?.productTitle ?? this.detectProductTitle() ?? void 0;
      const description = this.detectPageDescription() ?? void 0;
      const detected = await this.detectProductTypeRemote(image.imageUrl, title, description);
      if (detected) {
        productType = detected;
        typeSource = "auto_detect";
      }
    }
    if (!productType) {
      throw new exports.SDKError({
        code: "PRODUCT_TYPE_NOT_FOUND",
        message: "Could not detect product type. Pass productType manually or set product.rules in config.",
        recoverable: false
      });
    }
    return {
      image,
      productType,
      productTypeSource: typeSource,
      productId: overrides?.productId,
      productTitle: overrides?.productTitle ?? this.detectProductTitle() ?? void 0,
      pageUrl: typeof window !== "undefined" ? window.location.href : void 0
    };
  }
  // ── Product image resolution ────────────────────────────────────────────────
  async resolveProductImage(manualUrl) {
    if (manualUrl) {
      return { imageUrl: manualUrl, source: "manual", confidence: 1 };
    }
    if (this.config.imageSelector) {
      const url = this.extractImageFromSelector(this.config.imageSelector);
      if (url) return { imageUrl: url, source: "selector", confidence: 0.95 };
    }
    if (this.config.detectFromStructuredData) {
      const url = this.extractFromStructuredData();
      if (url) return { imageUrl: url, source: "structured_data", confidence: 0.9 };
    }
    if (this.config.detectFromDom) {
      const url = this.extractFromDomHeuristic();
      if (url) return { imageUrl: url, source: "dom_heuristic", confidence: 0.6 };
    }
    return null;
  }
  extractImageFromSelector(selector) {
    try {
      const el = document.querySelector(selector);
      if (!el) return null;
      if (el instanceof HTMLImageElement) return el.src || el.getAttribute("data-src") || null;
      const img = el.querySelector("img");
      return img?.src || img?.getAttribute("data-src") || null;
    } catch {
      return null;
    }
  }
  extractFromStructuredData() {
    try {
      const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      for (const script of scripts) {
        const data = JSON.parse(script.textContent || "");
        const type = data["@type"];
        if (type === "Product" || Array.isArray(type) && type.includes("Product")) {
          const image = data.image;
          if (typeof image === "string") return image;
          if (Array.isArray(image) && typeof image[0] === "string") return image[0];
          if (typeof image?.url === "string") return image.url;
        }
      }
    } catch {
    }
    return null;
  }
  extractFromDomHeuristic() {
    const selectors = [
      ".product__image img",
      ".product-image img",
      ".product-photo img",
      "[data-product-image] img",
      ".pdp-image img",
      'img[itemprop="image"]',
      '.gallery__image img[src*="product"]'
    ];
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el?.src) return el.src;
      } catch {
      }
    }
    return null;
  }
  // ── Product type resolution (local) ────────────────────────────────────────
  resolveProductTypeLocal(manualType) {
    if (manualType) return { productType: manualType, source: "manual" };
    if (this.config.productType) return { productType: this.config.productType, source: "manual" };
    if (this.config.rules?.length) {
      const matched = this.matchRules();
      if (matched) return { productType: matched, source: "config_rule" };
    }
    const detected = this.detectFromPage();
    if (detected) return { productType: detected, source: "auto_detect" };
    return { productType: null, source: "auto_detect" };
  }
  matchRules() {
    if (!this.config.rules) return null;
    const url = typeof window !== "undefined" ? window.location.href : "";
    const title = this.detectProductTitle()?.toLowerCase() ?? "";
    for (const rule of this.config.rules) {
      const { match, productType } = rule;
      if (match.urlPattern && !new RegExp(match.urlPattern).test(url)) continue;
      if (match.titleContains && !title.includes(match.titleContains.toLowerCase())) continue;
      return productType;
    }
    return null;
  }
  detectFromPage() {
    const text = [
      typeof window !== "undefined" ? window.location.href : "",
      document.title,
      document.querySelector('meta[name="description"]')?.getAttribute("content") ?? ""
    ].join(" ").toLowerCase();
    if (/sunglass|eyewear|eyeglasses|optical/.test(text)) return "sunglasses";
    if (/women.*dress|women.*shirt|womens.*cloth/.test(text)) return "womens_clothing";
    if (/men.*shirt|mens.*cloth|menswear/.test(text)) return "mens_clothing";
    if (/kids.*cloth|children.*wear|boys.*girls/.test(text)) return "kids_clothing";
    if (/sneaker|shoe|boot|footwear/.test(text)) return "footwear";
    if (/handbag|purse|tote bag|shoulder bag/.test(text)) return "bags";
    if (/ring|necklace|bracelet|earring|jewel/.test(text)) return "jewellery";
    if (/bedroom|mattress|bed frame/.test(text)) return "bedroom_furniture";
    if (/sofa|couch|living room/.test(text)) return "living_room_furniture";
    return null;
  }
  // ── Product type resolution (remote LLM fallback) ──────────────────────────
  /**
   * Optional remote product-type detector (POST .../api/detect-product-type on your proxy).
   * Silently returns null on any failure — never breaks the pipeline.
   */
  async detectProductTypeRemote(imageUrl, title, description) {
    try {
      const body = await this.api.post("/api/detect-product-type", {
        imageUrl,
        title,
        description
      });
      if (body?.productType && body.confident !== false) {
        return body.productType;
      }
      return null;
    } catch {
      return null;
    }
  }
  // ── Page metadata helpers ───────────────────────────────────────────────────
  detectProductTitle() {
    return document.querySelector("h1")?.textContent?.trim() ?? document.querySelector('meta[property="og:title"]')?.content ?? null;
  }
  detectPageDescription() {
    return document.querySelector('meta[name="description"]')?.content ?? document.querySelector('meta[property="og:description"]')?.content ?? null;
  }
  // ── SPA support ─────────────────────────────────────────────────────────────
  async refreshContext(overrides) {
    return this.getContext(overrides);
  }
};

// src/personalization.ts
init_errors();
function formatResultUrl(rawUrl) {
  if (/[?&](?:X-Goog-Signature|X-Amz-Signature|Signature|token)=/i.test(rawUrl)) {
    return rawUrl;
  }
  const sep = rawUrl.includes("?") ? "&" : "?";
  return `${rawUrl}${sep}t=${Date.now()}`;
}
var POSE_TAG_FROM_CATEGORY = {
  male_full_body: "1",
  female_full_body: "1",
  kid_boy_full_body: "1",
  kid_girl_full_body: "1",
  male_face_closeup: "3",
  female_face_closeup: "3",
  kid_boy_face_closeup: "3",
  kid_girl_face_closeup: "3"
  // room_* categories intentionally omitted — no pose concept for furniture
};
var PRODUCT_TYPE_LABEL = {
  sunglasses: "sunglasses",
  eyeglasses: "eyeglasses",
  mens_clothing: "mens clothing",
  womens_clothing: "womens clothing",
  kids_clothing: "kids clothing",
  footwear: "footwear",
  jewellery: "jewellery necklace",
  earrings: "earrings",
  bags: "bag",
  makeup_lipstick: "lipstick",
  makeup_foundation: "foundation",
  makeup_mascara: "mascara",
  bedroom_furniture: "bedroom furniture",
  bathroom_furniture: "bathroom furniture",
  living_room_furniture: "living room furniture",
  dining_room_furniture: "dining room furniture",
  kitchen_furniture: "kitchen furniture",
  home_decor: "home decor"
};
var PersonalizationService = class {
  constructor(api, cache, config, analytics, bus, orgId) {
    this.api = api;
    this.cache = cache;
    this.config = config;
    this.analytics = analytics;
    this.bus = bus;
    this.orgId = orgId;
  }
  async personalize(opts) {
    const {
      userImage,
      userImageUrl,
      userImageHash,
      userImageCategory,
      productImageUrl,
      productImageHash,
      productType,
      category,
      abortSignal
    } = opts;
    const cacheKey = this.cache.resultKey(
      this.orgId,
      userImageHash,
      productImageHash,
      productType
    );
    const cached = await this.cache.getResult(cacheKey);
    if (cached) {
      this.analytics.personalizationCacheHit(cacheKey, productType);
      this.bus.emit("personalization:cache_hit", { imageUrl: cached, cacheHit: true, jobId: cacheKey });
      return { imageUrl: cached, cacheHit: true, jobId: cacheKey };
    }
    this.analytics.personalizationRequested(productImageUrl, productType);
    this.bus.emit("personalization:requested", { productImageUrl });
    let jobId = null;
    const activeJobKey = this.cache.activeJobKey(this.orgId, cacheKey);
    if (this.config.cache.restoreActiveJobs) {
      const activeJob = await this.cache.getActiveJob(activeJobKey);
      if (activeJob && Date.now() - activeJob.startedAt < this.config.cache.activeJobMaxAgeMs) {
        jobId = activeJob.jobId;
        console.info(`[personalize-sdk] Restoring active job ${jobId}`);
      }
    }
    const { ENDPOINTS: ENDPOINTS2 } = await Promise.resolve().then(() => (init_api_client(), api_client_exports));
    const isFurniture = category === "furniture";
    if (!jobId) {
      if (abortSignal?.aborted) {
        this.bus.emit("personalization:cancelled", {});
        throw new Error("Cancelled");
      }
      const form = new FormData();
      let submitPath;
      if (isFurniture) {
        form.append("user_image", userImage, "room.jpg");
        form.append("garment_image_url", productImageUrl);
        form.append("product_type", PRODUCT_TYPE_LABEL[productType] ?? productType);
        form.append("category", category);
        submitPath = ENDPOINTS2.submit;
      } else {
        form.append("user_image", userImage, "profile.jpg");
        form.append("garment_image_url", productImageUrl);
        form.append("product_type", PRODUCT_TYPE_LABEL[productType] ?? productType);
        form.append("category", category);
        const poseTag = POSE_TAG_FROM_CATEGORY[userImageCategory];
        if (poseTag !== void 0) {
          form.append("tag", poseTag);
        }
        submitPath = ENDPOINTS2.submit;
      }
      const body = await this.api.post(submitPath, form);
      jobId = typeof body.job_id === "string" ? body.job_id : null;
      if (!jobId) throw jobFailedError({ response: body });
      await this.cache.setActiveJob(activeJobKey, jobId);
      this.analytics.personalizationJobCreated(jobId);
      this.bus.emit("personalization:job_created", { jobId });
    }
    this.bus.emit("personalization:polling_started", { jobId });
    const statusPath = `${ENDPOINTS2.status}/${jobId}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutMs = this.config.pollIntervalMs * this.config.pollMaxAttempts;
      const timeoutHandle = setTimeout(() => {
        if (settled) return;
        settled = true;
        void this.cache.clearActiveJob(activeJobKey);
        reject(jobTimeoutError(this.config.pollMaxAttempts));
      }, timeoutMs);
      this.api.stream(
        statusPath,
        async (event) => {
          if (settled) return;
          const status = event.status;
          const resultUrl = event.result_url;
          if (status === "COMPLETED" && resultUrl) {
            settled = true;
            clearTimeout(timeoutHandle);
            let clean = formatResultUrl(resultUrl);
            const resultId = (/\/results\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(resultUrl) || [])[1];
            const got = resultId ? await this.api.getBytes(`/result/${resultId}`) : null;
            let kept = "";
            if (got) {
              try {
                await this.cache.setResult(cacheKey, "", this.config.cache.resultTtlMs, got.bytes, got.contentType);
                kept = await this.cache.getResult(cacheKey) || "";
              } catch {
                kept = "";
              }
            }
            if (kept) {
              clean = kept;
              void this.api.post("/received", { result_id: resultId, job_id: jobId }).catch(() => {
              });
            } else {
              await this.cache.setResult(cacheKey, clean, this.config.cache.resultTtlMs);
              void this.cache.cacheResultBytes(cacheKey, clean, this.config.cache.resultTtlMs);
            }
            await this.cache.clearActiveJob(activeJobKey);
            this.analytics.personalizationCompleted(jobId, productType, false);
            this.bus.emit("personalization:completed", { imageUrl: clean, cacheHit: false, jobId });
            resolve({ imageUrl: clean, cacheHit: false, jobId });
          }
          if (status === "FAILED") {
            settled = true;
            clearTimeout(timeoutHandle);
            await this.cache.clearActiveJob(activeJobKey);
            const message = event.message ?? "Try-on job failed on server";
            reject(jobFailedError({ jobId, message }));
          }
        },
        abortSignal
      ).catch((e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        void this.cache.clearActiveJob(activeJobKey);
        if (e.name === "AbortError") {
          this.bus.emit("personalization:cancelled", { jobId: jobId ?? void 0 });
          reject(new Error("Cancelled"));
        } else {
          reject(normalizeError(e));
        }
      });
    });
  }
};

// src/measurement.ts
var FACE_CLUSTER_THRESHOLD = 0.55;
var BODY_SIZING_FRONT_MIN = 80;
var BODY_SIZING_FRONT_SOFT = 45;
var FACE_SIZING_FRONT_MIN = 70;
var FACE_SIZING_FRONT_SOFT = 45;
var DEFAULT_BODY_LIMIT = 3;
var DEFAULT_FACE_LIMIT = 5;
function euclideanDistance(a, b) {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}
function averageDescriptor(members) {
  if (!members.length) return [];
  const len = members[0].faceDescriptor?.length ?? 0;
  if (!len) return [];
  const out = new Array(len).fill(0);
  let count = 0;
  for (const m of members) {
    if (!m.faceDescriptor?.length) continue;
    count++;
    for (let i = 0; i < len; i++) out[i] += m.faceDescriptor[i];
  }
  if (!count) return [];
  for (let i = 0; i < len; i++) out[i] /= count;
  return out;
}
function clusterScanIndex(scanIndex) {
  const eligible = scanIndex.filter((e) => e.faceDescriptor?.length);
  const sorted = [...eligible].sort((a, b) => a.photoId.localeCompare(b.photoId));
  const clusters = [];
  for (const entry of sorted) {
    const desc = entry.faceDescriptor;
    let matched = null;
    let bestDist = Infinity;
    for (const cluster of clusters) {
      const d = euclideanDistance(desc, cluster.centroid);
      if (d < FACE_CLUSTER_THRESHOLD && d < bestDist) {
        bestDist = d;
        matched = cluster;
      }
    }
    if (matched) {
      matched.members.push(entry);
      matched.centroid = averageDescriptor(matched.members);
    } else {
      clusters.push({
        id: clusters.length,
        members: [entry],
        centroid: [...desc]
      });
    }
  }
  return clusters;
}
function sortBodyRows(rows) {
  return [...rows].sort((a, b) => {
    if (a.poseRank !== b.poseRank) {
      if (a.poseRank === 0) return 1;
      if (b.poseRank === 0) return -1;
      return a.poseRank - b.poseRank;
    }
    return b.frontScore - a.frontScore;
  });
}
function selectBodyPhotos(rows, limit) {
  const eligible = rows.filter((r) => r.poseRank > 0);
  const strict = eligible.filter(
    (r) => r.frontScore >= BODY_SIZING_FRONT_MIN && r.poseRank >= 1 && r.poseRank <= 2
  );
  const frontOnly = eligible.filter((r) => r.frontScore >= BODY_SIZING_FRONT_MIN);
  const soft = eligible.filter((r) => r.frontScore >= BODY_SIZING_FRONT_SOFT);
  let tier = "none";
  let pool = [];
  if (strict.length) {
    tier = "strict_full_body";
    pool = sortBodyRows(strict);
  } else if (frontOnly.length) {
    tier = "fallback_front_any_pose";
    pool = sortBodyRows(frontOnly);
  } else if (soft.length) {
    tier = "fallback_soft_front";
    pool = sortBodyRows(soft);
  }
  const pickedRows = pool.slice(0, limit);
  const pickedIds = new Set(pickedRows.map((r) => r.photoId));
  if (pickedRows.length < limit) {
    for (const source of [sortBodyRows(frontOnly), sortBodyRows(soft), sortBodyRows(eligible)]) {
      for (const row of source) {
        if (pickedRows.length >= limit) break;
        if (pickedIds.has(row.photoId)) continue;
        pickedRows.push(row);
        pickedIds.add(row.photoId);
      }
      if (pickedRows.length >= limit) break;
    }
    if (pickedRows.length > pool.length && tier !== "none") tier = `${tier}+backfill`;
  }
  return { picked: pickedRows.map((r) => r.blob), tier };
}
function scoreFaceRow(entry) {
  const front = entry.frontScore;
  if (entry.faceAreaRatio < 0.04) {
    return { ...entry, portraitScore: front, faceRank: 0 };
  }
  const portraitScore = Math.round(front * 0.55 + Math.min(100, entry.faceAreaRatio * 400) * 0.45);
  if (entry.poseRank >= 1 && entry.poseRank <= 2) {
    if (entry.faceAreaRatio >= 0.07 && front >= FACE_SIZING_FRONT_SOFT) {
      return {
        ...entry,
        portraitScore: Math.max(portraitScore, Math.round(front * 0.88)),
        faceRank: front >= FACE_SIZING_FRONT_MIN ? 5 : 4
      };
    }
    return { ...entry, portraitScore: Math.round(portraitScore * 0.55), faceRank: 1 };
  }
  if (entry.poseRank === 3 && portraitScore >= FACE_SIZING_FRONT_MIN) {
    return { ...entry, portraitScore, faceRank: 4 };
  }
  if (portraitScore >= FACE_SIZING_FRONT_MIN) {
    return { ...entry, portraitScore, faceRank: 3 };
  }
  if (portraitScore >= FACE_SIZING_FRONT_SOFT) {
    return { ...entry, portraitScore, faceRank: 2 };
  }
  return { ...entry, portraitScore, faceRank: 0 };
}
function sortFaceRows(rows) {
  return [...rows].sort((a, b) => {
    if (a.faceRank !== b.faceRank) {
      if (a.faceRank === 0) return 1;
      if (b.faceRank === 0) return -1;
      return b.faceRank - a.faceRank;
    }
    return b.portraitScore - a.portraitScore;
  });
}
function selectFacePhotos(rows, limit) {
  const scored = rows.map(scoreFaceRow);
  const eligible = scored.filter((r) => r.faceRank > 0);
  const strict = eligible.filter((r) => r.faceRank >= 3 && r.portraitScore >= FACE_SIZING_FRONT_MIN);
  const frontal = eligible.filter((r) => r.portraitScore >= FACE_SIZING_FRONT_MIN);
  const soft = eligible.filter((r) => r.portraitScore >= FACE_SIZING_FRONT_SOFT);
  let tier = "none";
  let pool = [];
  if (strict.length) {
    tier = "strict_portrait";
    pool = sortFaceRows(strict);
  } else if (frontal.length) {
    tier = "frontal_portrait";
    pool = sortFaceRows(frontal);
  } else if (soft.length) {
    tier = "soft_frontal";
    pool = sortFaceRows(soft);
  }
  let picked = pool.slice(0, limit);
  if (!picked.length && rows.length === 1) {
    picked = scored;
    tier = "single_photo";
  }
  return { picked: picked.map((r) => r.blob), tier };
}
function findClusterForHash(clusters, hash) {
  if (!hash) return null;
  return clusters.find((c) => c.members.some((m) => m.hash === hash)) ?? null;
}
function profileKeyForEntry(entry) {
  if (entry.age < 13) return entry.gender === "male" ? "kid_boy" : "kid_girl";
  return entry.gender;
}
function pickMeasurementShortlists(scanIndex, options = {}) {
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const faceLimit = options.faceLimit ?? DEFAULT_FACE_LIMIT;
  const clusters = clusterScanIndex(scanIndex);
  const out = {};
  const profileKeys = ["female", "male", "kid_boy", "kid_girl"];
  for (const profileKey of profileKeys) {
    const assetHash = Object.entries(options.profileHashes ?? {}).find(
      ([, k]) => k === profileKey
    )?.[0];
    let members = [];
    const cluster = findClusterForHash(clusters, assetHash);
    if (cluster) {
      members = cluster.members;
    } else {
      members = scanIndex.filter((e) => profileKeyForEntry(e) === profileKey);
    }
    if (!members.length) continue;
    const body = selectBodyPhotos(members, bodyLimit);
    const face = selectFacePhotos(members, faceLimit);
    out[profileKey] = {
      bodyPhotos: body.picked,
      facePhotos: face.picked,
      bodyTier: body.tier,
      faceTier: face.tier,
      clusterId: cluster?.id ?? null
    };
  }
  return out;
}
function selectBodyPair(scanIndex, gender) {
  const pool = scanIndex.filter((e) => e.gender === gender);
  const frontStanding = pool.filter((e) => e.poseRank >= 1 && e.poseRank <= 2);
  const sortFront = (rows) => [...rows].sort((a, b) => a.poseRank - b.poseRank || b.frontScore - a.frontScore);
  const frontArms = sortFront(frontStanding.filter((e) => e.armsAway));
  const frontAny = sortFront(frontStanding);
  const frontCands = frontArms.length ? frontArms.concat(frontAny.filter((e) => !e.armsAway)) : frontAny;
  const bestFront = frontCands[0] ?? null;
  const sideCands = pool.filter((e) => e.sideRank >= 1).sort((a, b) => a.frontScore - b.frontScore);
  const bestSide = sideCands[0] ?? null;
  const frontReasons = [];
  if (!bestFront) frontReasons.push("Stand facing the camera, full body in frame.");
  else if (!bestFront.armsAway) frontReasons.push("Hold your arms slightly away from your body.");
  const sideReasons = [];
  if (!bestSide) sideReasons.push("Turn fully sideways, full body in frame.");
  const frontOk = !!(bestFront && bestFront.armsAway);
  const sideOk = !!bestSide;
  const action = frontOk && sideOk ? "measure" : !frontOk && !sideOk ? "ask_both" : !frontOk ? "ask_front" : "ask_side";
  return {
    front: bestFront?.blob ?? null,
    side: bestSide?.blob ?? null,
    frontOk,
    sideOk,
    reasons: { front: frontReasons, side: sideReasons },
    candidates: {
      front: frontCands.map((e) => ({ file: e.blob, frontScore: e.frontScore, poseRank: e.poseRank, armsAway: e.armsAway })),
      side: sideCands.map((e) => ({ file: e.blob, sideRank: e.sideRank, frontScore: e.frontScore }))
    },
    action
  };
}
function buildScanIndexFromCandidates(candidates) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  return candidates.map((c, i) => {
    const hash = `${c.file.name}-${c.file.size}-${c.file.lastModified}`;
    return {
      photoId: `scan_${i}_${hash}`,
      fileName: c.file.name,
      hash,
      blob: c.file,
      gender: c.gender,
      age: c.age,
      genderProbability: c.genderProbability,
      detectionScore: c.detectionScore,
      faceAreaRatio: c.faceAreaRatio,
      frontScore: c.frontScore,
      frontLabel: c.frontLabel,
      poseRank: c.poseRank,
      poseLabel: c.poseLabel,
      armsAway: c.armsAway ?? false,
      sideRank: c.sideRank ?? 0,
      faceDescriptor: c.faceDescriptor ? Array.from(c.faceDescriptor) : void 0,
      passesFullBody: c.frontScore >= BODY_SIZING_FRONT_MIN && c.poseRank > 0 && c.poseRank <= 2,
      passesFaceCloseup: c.frontScore >= BODY_SIZING_FRONT_MIN,
      scannedAt: now
    };
  });
}

// src/selection.ts
init_errors();

// src/room-classifier.ts
var ONNX_RUNTIME_CDN = "https://storage.googleapis.com/gennoctua/storefront-libs/onnxruntime-web@1.18.0/dist/ort.min.js";
var ONNX_WASM_PATH = "https://storage.googleapis.com/gennoctua/storefront-libs/onnxruntime-web@1.18.0/dist/";
var DEFAULT_ROOM_MODEL_URL = "https://storage.googleapis.com/gennoctua/yolo11n.onnx";
var FURNITURE_CLASS_MAP = {
  "chair": 56,
  "couch": 57,
  "bed": 59,
  "dining table": 60,
  "tv": 62
};
var RAW_SCORE_THRESHOLD = 0.15;
var CLASS_THRESHOLDS = {
  "bed": 0.05
  // lowered: arch-headboard / upholstered beds often score 0.05–0.10
};
var MAX_BOXES_PER_CLASS = {
  "chair": 4,
  // dining set / lounge chairs
  "couch": 2,
  // L-shaped sectionals
  "bed": 2,
  // twin beds
  "tv": 1,
  // one TV per room
  "dining table": 1
  // one table per room
};
var CENTRE_MIN_DIST_PX = 80;
function inferRoom(detections, rawMax) {
  let livingScore = 0;
  let bedroomScore = 0;
  let diningScore = 0;
  let bedConf = 0;
  let bedArea = 0;
  let couchConf = 0;
  let couchArea = 0;
  let topLabel = "";
  let topScore = 0;
  const hasDiningTable = detections.some((d) => d.label === "dining table");
  const hasCouchOrTV = detections.some((d) => d.label === "couch" || d.label === "tv");
  const highConfChairs = detections.filter((d) => d.label === "chair" && d.confidence >= 0.5);
  const chairsOnlyDining = !hasDiningTable && !hasCouchOrTV && highConfChairs.length >= 2;
  const couchConfPrepass = detections.filter((d) => d.label === "couch").reduce((max, d) => Math.max(max, d.confidence), 0);
  for (const d of detections) {
    if (d.confidence > topScore) {
      topScore = d.confidence;
      topLabel = d.label;
    }
    switch (d.label) {
      case "bed":
        bedroomScore += d.confidence > 0.5 ? 3 : 2;
        if (d.confidence > bedConf) {
          bedConf = d.confidence;
          bedArea = d.areaPercentage;
        }
        break;
      case "couch":
        if (d.confidence > 0.4) {
          livingScore += d.areaPercentage >= 0.08 ? 2 : 1.5;
        }
        if (d.confidence > couchConf) {
          couchConf = d.confidence;
          couchArea = d.areaPercentage;
        }
        break;
      case "tv":
        livingScore += 1.5;
        break;
      case "chair":
        if (hasDiningTable || chairsOnlyDining) diningScore += 0.5;
        else livingScore += 0.8;
        break;
      case "dining table":
        if (couchConfPrepass > 0.8) {
          break;
        }
        if (couchConfPrepass > 0.4 && d.confidence > 0.4) {
          break;
        }
        if (d.areaPercentage >= 0.08) diningScore += 2;
        else if (d.areaPercentage >= 0.03) diningScore += 1;
        break;
    }
  }
  if (bedroomScore > 0 && couchConf > bedConf * 0.95 && couchConf > 0.4 && couchArea > bedArea + 0.05) {
    bedroomScore = 0;
  }
  const hasTV = detections.some((d) => d.label === "tv");
  if (bedroomScore > 0 && hasTV && bedConf < 0.32) {
    bedroomScore = 0;
  }
  if (bedConf > 0 && bedConf < 0.15) {
    const otherFurniture = detections.filter((d) => d.label !== "bed");
    if (otherFurniture.length === 0 && (rawMax["couch"] ?? 0) > 0.02) {
      bedroomScore = 0;
      livingScore += 1.5;
    }
  }
  const maxScore = Math.max(livingScore, bedroomScore, diningScore);
  if (maxScore < 1.5) return null;
  let room;
  if (bedroomScore === maxScore) room = "bedroom";
  else if (diningScore > livingScore) room = "dining_room";
  else room = "living_room";
  return { room, score: maxScore, topLabel };
}
var roomClassifierPromise = null;
function loadOrtScript() {
  return new Promise((resolve, reject) => {
    if (window.ort) {
      resolve();
      return;
    }
    if (document.querySelector(`script[src="${ONNX_RUNTIME_CDN}"]`)) {
      const iv = setInterval(() => {
        if (window.ort) {
          clearInterval(iv);
          resolve();
        }
      }, 50);
      setTimeout(() => {
        clearInterval(iv);
        reject(new Error("ort load timeout"));
      }, 2e4);
      return;
    }
    const s = document.createElement("script");
    s.src = ONNX_RUNTIME_CDN;
    s.async = true;
    s.onload = () => setTimeout(resolve, 100);
    s.onerror = () => reject(new Error(`Failed to load ONNX Runtime: ${ONNX_RUNTIME_CDN}`));
    document.head.appendChild(s);
  });
}
function ensureRoomClassifierReady(modelUrl = DEFAULT_ROOM_MODEL_URL) {
  if (!roomClassifierPromise) {
    roomClassifierPromise = (async () => {
      await loadOrtScript();
      const ort = window.ort;
      if (!ort) throw new Error("onnxruntime-web did not expose window.ort");
      ort.env.wasm.wasmPaths = ONNX_WASM_PATH;
      const session = await ort.InferenceSession.create(modelUrl, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all"
      });
      return { ort, session };
    })();
  }
  return roomClassifierPromise;
}
function resetRoomClassifier() {
  roomClassifierPromise = null;
}
var YOLO_INPUT_SIZE = 640;
function preprocessForYolo(img, ort) {
  const S = YOLO_INPUT_SIZE;
  const canvas = document.createElement("canvas");
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas 2d context unavailable");
  ctx.drawImage(img, 0, 0, S, S);
  const { data } = ctx.getImageData(0, 0, S, S);
  const float32 = new Float32Array(3 * S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const pi = (y * S + x) * 4;
      const ch = y * S + x;
      float32[0 * S * S + ch] = data[pi] / 255;
      float32[1 * S * S + ch] = data[pi + 1] / 255;
      float32[2 * S * S + ch] = data[pi + 2] / 255;
    }
  }
  return new ort.Tensor("float32", float32, [1, 3, S, S]);
}
function parseOutputs(outputs, outputNames) {
  const S = YOLO_INPUT_SIZE;
  const out = outputs[outputNames[0]];
  if (!out || out.type !== "float32" || out.dims[2] !== 8400) {
    return { dets: [], rawMax: {} };
  }
  const N = 8400;
  const data = out.data;
  const dets = [];
  const rawMax = {};
  for (const [label, classIdx] of Object.entries(FURNITURE_CLASS_MAP)) {
    const row = (4 + classIdx) * N;
    const maxCount = MAX_BOXES_PER_CLASS[label] ?? 1;
    const threshold = CLASS_THRESHOLDS[label] ?? RAW_SCORE_THRESHOLD;
    let classRawMax = 0;
    for (let b = 0; b < N; b++) {
      if (data[row + b] > classRawMax) classRawMax = data[row + b];
    }
    rawMax[label] = classRawMax;
    const candidates = [];
    for (let b = 0; b < N; b++) {
      const s = data[row + b];
      if (s > threshold) candidates.push({ idx: b, score: s });
    }
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => b.score - a.score);
    const accepted = [];
    for (const { idx, score } of candidates) {
      if (accepted.length >= maxCount) break;
      const cx = data[0 * N + idx];
      const cy = data[1 * N + idx];
      const tooClose = accepted.some((a) => {
        const dx = cx - a.cx, dy = cy - a.cy;
        return Math.sqrt(dx * dx + dy * dy) < CENTRE_MIN_DIST_PX;
      });
      if (tooClose) continue;
      const w = data[2 * N + idx];
      const h = data[3 * N + idx];
      accepted.push({ cx, cy, score, area: w * h / (S * S) });
    }
    for (const { score, area } of accepted) {
      dets.push({ label, confidence: score, areaPercentage: area });
    }
  }
  return { dets: dets.sort((a, b) => b.confidence - a.confidence), rawMax };
}
async function classifyRoom(file, modelUrl) {
  try {
    const { ort, session } = await ensureRoomClassifierReady(modelUrl);
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      const url = URL.createObjectURL(file);
      el.onload = () => {
        URL.revokeObjectURL(url);
        resolve(el);
      };
      el.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("image load failed"));
      };
      el.src = url;
    });
    const imageTensor = preprocessForYolo(img, ort);
    const feeds = {
      [session.inputNames[0]]: imageTensor
    };
    const output = await session.run(feeds);
    const { dets, rawMax } = parseOutputs(output, session.outputNames);
    const detections = dets;
    const result = inferRoom(detections, rawMax);
    if (!result) {
      return {
        roomType: "other",
        confidence: 0,
        yoloScore: 0,
        isRoom: false,
        label: detections[0]?.label ?? "none"
      };
    }
    return {
      roomType: result.room,
      // Normalise raw score (typical range 1.5–6) to 0–1
      confidence: Math.min(1, result.score / 6),
      yoloScore: result.score,
      isRoom: true,
      label: result.topLabel
    };
  } catch {
    return { roomType: "other", confidence: 0, yoloScore: 0, isRoom: false, label: "error" };
  }
}

// src/selection.ts
var FACE_API_CDN = "https://storage.googleapis.com/gennoctua/storefront-libs/face-api.js@0.22.2/dist/face-api.min.js";
var FACE_MODELS_CDN = "https://storage.googleapis.com/gennoctua/storefront-libs/face-api-models@1.7.12/model/";
var MEDIAPIPE_TASKS_URL = "https://storage.googleapis.com/gennoctua/storefront-libs/mediapipe-tasks-vision@0.10.3/vision_bundle.mjs";
var MEDIAPIPE_TASKS_WASM_URL = "https://storage.googleapis.com/gennoctua/storefront-libs/mediapipe-tasks-vision@0.10.3/wasm";
var POSE_MODEL_URL = "https://storage.googleapis.com/gennoctua/storefront-libs/mediapipe-models/pose_landmarker_full/float16/1/pose_landmarker_full.task";
var MAX_IMAGES = 80;
var POSE_FRONT_FACING_MIN_SCORE = 65;
var KP_MIN_CONF = 0.16;
var KP_LOWER_MIN_CONF = 0.28;
var POSE_SHOULDER_LEVEL_MAX = 0.08;
var POSE_HIP_LEVEL_MAX = 0.08;
var POSE_CENTER_OFFSET_MAX = 0.16;
var POSE_MIN_BODY_HEIGHT = 0.46;
var POSE_MIN_SHOULDER_WIDTH = 0.12;
var ARM_ABD_MIN = 5;
var SIDE_RATIO_MAX = 0.45;
var ROOM_TYPE_TO_CATEGORY = {
  bedroom: "room_bedroom",
  living_room: "room_living_room",
  dining_room: "room_dining_room",
  kitchen: "room_kitchen",
  bathroom: "room_bathroom",
  other: null
};
if (typeof window !== "undefined") {
  const _orig = console.error.bind(console);
  console.error = (...args) => {
    if (String(args[0]).includes("Created TensorFlow Lite XNNPACK delegate")) return;
    _orig(...args);
  };
}
var faceApiPromise = null;
var posePromise = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load script: ${src}`));
    document.head.appendChild(script);
  });
}
function ensureFaceApiReady() {
  if (!faceApiPromise) {
    faceApiPromise = (async () => {
      await loadScript(FACE_API_CDN);
      const faceapi = window.faceapi;
      if (!faceapi) throw new Error("face-api.js did not initialize");
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(FACE_MODELS_CDN),
        faceapi.nets.faceLandmark68TinyNet.loadFromUri(FACE_MODELS_CDN),
        faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODELS_CDN),
        faceapi.nets.ageGenderNet.loadFromUri(FACE_MODELS_CDN)
      ]);
      return faceapi;
    })();
  }
  return faceApiPromise;
}
function patchWasmStreamingForIOS() {
  if (typeof WebAssembly === "undefined") return;
  const isIOS = isIOSDevice();
  const supportsStreaming = typeof WebAssembly.compileStreaming === "function";
  if (!supportsStreaming || isIOS) {
    const wa = WebAssembly;
    wa.compileStreaming = async (source) => {
      const res = await Promise.resolve(source);
      const buf = await res.arrayBuffer();
      return WebAssembly.compile(buf);
    };
    wa.instantiateStreaming = async (source, imports) => {
      const res = await Promise.resolve(source);
      const buf = await res.arrayBuffer();
      return WebAssembly.instantiate(buf, imports);
    };
  }
}
function ensurePoseReady() {
  if (!posePromise) {
    posePromise = (async () => {
      patchWasmStreamingForIOS();
      const { FilesetResolver, PoseLandmarker } = await import(
        /* webpackIgnore: true */
        MEDIAPIPE_TASKS_URL
      );
      const resolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_TASKS_WASM_URL);
      return PoseLandmarker.createFromOptions(resolver, {
        baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate: "CPU" },
        runningMode: "IMAGE",
        numPoses: 4,
        minPoseDetectionConfidence: 0.25,
        minPosePresenceConfidence: 0.25,
        minTrackingConfidence: 0.25
      });
    })();
  }
  return posePromise;
}
function isIOSDevice() {
  if (typeof navigator === "undefined") return false;
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}
function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Could not read ${file.name}`));
    };
    img.src = url;
  });
}
function hashFile(file) {
  return `${file.name}-${file.size}-${file.lastModified}`;
}
function filterValidImages(fileList) {
  return Array.from(fileList || []).filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic)$/i.test(f.name)).slice(0, MAX_IMAGES);
}
function pt(kp, index) {
  const p = kp[index];
  if (!p || typeof p.visibility === "number" && p.visibility < KP_MIN_CONF) return null;
  return p;
}
function ptLower(kp, index) {
  const p = kp[index];
  if (!p || typeof p.visibility === "number" && p.visibility < KP_LOWER_MIN_CONF) return null;
  return p;
}
function computeArmsAway(kp) {
  const ls = pt(kp, 11), rs = pt(kp, 12), le = pt(kp, 13), re = pt(kp, 14), lh = pt(kp, 23), rh = pt(kp, 24);
  if (!ls || !rs || !lh || !rh) return false;
  const shMidX = (ls.x + rs.x) / 2, shMidY = (ls.y + rs.y) / 2;
  const dx = (lh.x + rh.x) / 2 - shMidX, dy = (lh.y + rh.y) / 2 - shMidY;
  const abd = (sh, el) => {
    if (!el) return 0;
    const ux = el.x - sh.x, uy = el.y - sh.y;
    const dot = ux * dx + uy * dy;
    const mag = Math.hypot(ux, uy) * Math.hypot(dx, dy) + 1e-9;
    return Math.acos(Math.max(-1, Math.min(1, dot / mag))) * 180 / Math.PI;
  };
  return Math.min(abd(ls, le), abd(rs, re)) >= ARM_ABD_MIN;
}
function computeFrontFacingDiagnostic(kp) {
  const nose = pt(kp, 0);
  const leftEar = pt(kp, 7);
  const rightEar = pt(kp, 8);
  const leftShoulder = pt(kp, 11);
  const rightShoulder = pt(kp, 12);
  const leftHip = pt(kp, 23);
  const rightHip = pt(kp, 24);
  if (!leftShoulder || !rightShoulder) {
    return { score: 0, label: "side_facing" };
  }
  const shoulderWidth = Math.abs(leftShoulder.x - rightShoulder.x);
  const shoulderMidX = (leftShoulder.x + rightShoulder.x) / 2;
  const shoulderWidthScore = Math.min(100, shoulderWidth / 0.25 * 100);
  let hipWidthScore = 50;
  if (leftHip && rightHip) {
    const hipWidth = Math.abs(leftHip.x - rightHip.x);
    hipWidthScore = Math.min(100, hipWidth / 0.18 * 100);
  }
  const shoulderTilt = Math.abs(leftShoulder.y - rightShoulder.y);
  const shoulderLevelScore = Math.max(0, 100 - shoulderTilt / POSE_SHOULDER_LEVEL_MAX * 100);
  let hipLevelScore = 50;
  if (leftHip && rightHip) {
    const hipTilt = Math.abs(leftHip.y - rightHip.y);
    hipLevelScore = Math.max(0, 100 - hipTilt / POSE_HIP_LEVEL_MAX * 100);
  }
  const centerOffset = Math.abs(shoulderMidX - 0.5);
  const centerScore = Math.max(0, 100 - centerOffset / POSE_CENTER_OFFSET_MAX * 100);
  let torsoSymmetryScore = 50;
  if (leftHip && rightHip) {
    const hipMidX = (leftHip.x + rightHip.x) / 2;
    const torsoLean = Math.abs(shoulderMidX - hipMidX);
    torsoSymmetryScore = Math.max(0, 100 - torsoLean / 0.08 * 100);
  }
  const leftDist = Math.abs(leftShoulder.x - 0.5);
  const rightDist = Math.abs(rightShoulder.x - 0.5);
  const sideRatio = leftDist > rightDist ? leftDist / Math.max(rightDist, 1e-3) : rightDist / Math.max(leftDist, 1e-3);
  const widthBalanceScore = Math.max(0, 100 - (sideRatio - 1) * 100);
  let headScore = 50;
  if (nose && leftEar && rightEar) {
    const earMidX = (leftEar.x + rightEar.x) / 2;
    const earSpan = Math.abs(leftEar.x - rightEar.x);
    const noseDev = Math.abs(nose.x - earMidX);
    headScore = earSpan > 0.01 ? Math.max(0, 100 - noseDev / Math.max(earSpan * 0.3, 0.02) * 100) : 50;
  }
  const score = Math.round(
    shoulderWidthScore * 0.16 + hipWidthScore * 0.12 + shoulderLevelScore * 0.14 + hipLevelScore * 0.12 + centerScore * 0.14 + torsoSymmetryScore * 0.18 + widthBalanceScore * 0.06 + headScore * 0.08
  );
  const label = score >= POSE_FRONT_FACING_MIN_SCORE ? "front_facing" : score >= 45 ? "angled" : "side_facing";
  return { score, label };
}
function rankPoseCandidate(kp) {
  const { score: frontScore, label: frontLabel } = computeFrontFacingDiagnostic(kp);
  const armsAway = computeArmsAway(kp);
  const ls = pt(kp, 11);
  const rs = pt(kp, 12);
  const lh = pt(kp, 23);
  const rh = pt(kp, 24);
  if (!ls || !rs || !lh || !rh) {
    return { frontScore, frontLabel, poseRank: 0, poseLabel: "insufficient_keypoints", armsAway, sideRank: 0 };
  }
  const lk = ptLower(kp, 25);
  const rk = ptLower(kp, 26);
  const la = ptLower(kp, 27);
  const ra = ptLower(kp, 28);
  const hasKnees = !!(lk && rk);
  const hasAnkles = !!(la && ra);
  const bodyTop = Math.min(ls.y, rs.y);
  const bodyBottom = hasAnkles ? Math.max(la.y, ra.y) : hasKnees ? Math.max(lk.y, rk.y) : Math.max(lh.y, rh.y);
  const bodyHeight = bodyBottom - bodyTop;
  const isStanding = bodyHeight >= POSE_MIN_BODY_HEIGHT && ls.y < lh.y && rs.y < rh.y && // shoulders above hips
  (!hasKnees || lh.y < lk.y && rh.y < rk.y);
  const fullBodyStanding = hasAnkles && isStanding;
  const shoulderW = Math.abs(ls.x - rs.x);
  const torsoH = Math.abs((lh.y + rh.y) / 2 - (ls.y + rs.y) / 2);
  const shoulderRatio = torsoH > 0 ? shoulderW / torsoH : 1;
  const sideRank = fullBodyStanding && shoulderRatio < SIDE_RATIO_MAX ? 1 : 0;
  if (frontScore < POSE_FRONT_FACING_MIN_SCORE) {
    return { frontScore, frontLabel, poseRank: 0, poseLabel: "not_front_facing", armsAway, sideRank };
  }
  if (Math.abs(ls.x - rs.x) < POSE_MIN_SHOULDER_WIDTH) {
    return { frontScore, frontLabel, poseRank: 0, poseLabel: "shoulder_too_narrow", armsAway, sideRank };
  }
  if (hasAnkles && isStanding) return { frontScore, frontLabel, poseRank: 1, poseLabel: "full_body_standing", armsAway, sideRank };
  if (hasKnees && isStanding) return { frontScore, frontLabel, poseRank: 2, poseLabel: "knee_visible_standing", armsAway, sideRank };
  if (!hasKnees && !hasAnkles) return { frontScore, frontLabel, poseRank: 3, poseLabel: "upper_body_standing", armsAway, sideRank };
  if (hasAnkles) return { frontScore, frontLabel, poseRank: 4, poseLabel: "full_body_sitting", armsAway, sideRank };
  if (hasKnees) return { frontScore, frontLabel, poseRank: 5, poseLabel: "knee_visible_sitting", armsAway, sideRank };
  return { frontScore, frontLabel, poseRank: 3, poseLabel: "upper_body", armsAway, sideRank };
}
async function getPoseAssessment(file, detector) {
  const fallback = { frontScore: 0, frontLabel: "side_facing", poseRank: 0, poseLabel: "not_detected", armsAway: false, sideRank: 0 };
  try {
    const img = await fileToImage(file);
    const canvas = document.createElement("canvas");
    const maxSide = 1024;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    canvas.width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    canvas.height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const result = detector.detect(canvas);
    if (!result?.landmarks?.length) return fallback;
    if (result.landmarks.length > 1) {
      return { frontScore: 0, frontLabel: "side_facing", poseRank: 0, poseLabel: "multiple_poses", armsAway: false, sideRank: 0 };
    }
    return rankPoseCandidate(result.landmarks[0]);
  } catch {
    return fallback;
  }
}
async function selectImages(fileList, onProgress, personalizationMode) {
  const files = filterValidImages(fileList);
  if (files.length === 0) {
    throw new exports.SDKError({
      code: "UPLOAD_FAILED",
      message: "No valid image files found.",
      recoverable: true
    });
  }
  const rejections = {
    no_face_detected: 0,
    multiple_people: 0,
    low_gender_confidence: 0,
    not_front_facing: 0,
    no_full_body: 0
  };
  const modes = personalizationMode ?? ["all"];
  const hasAll = modes.includes("all");
  const hasFurniture = modes.includes("furniture");
  const hasPersonMode = modes.some((m) => m !== "furniture" && m !== "all");
  const needsFaceDetection = hasAll || hasPersonMode || !hasFurniture && !hasPersonMode;
  const needsRoomClassifier = hasAll || hasFurniture;
  onProgress?.({ phase: "loading_models", message: "Loading AI models..." });
  const [faceapi, pose] = needsFaceDetection ? await Promise.all([ensureFaceApiReady(), ensurePoseReady()]) : [null, null];
  const preCandidates = [];
  if (needsFaceDetection && faceapi) {
    const faceOpts = new faceapi.TinyFaceDetectorOptions({ inputSize: 608, scoreThreshold: 0.5 });
    const FACE_BATCH_SIZE = 3;
    let processed = 0;
    for (let i = 0; i < files.length; i += FACE_BATCH_SIZE) {
      const batch = files.slice(i, i + FACE_BATCH_SIZE);
      onProgress?.({
        phase: "categorizing",
        message: `Scanning faces ${processed + 1}\u2013${Math.min(processed + batch.length, files.length)} of ${files.length}...`,
        current: processed,
        total: files.length
      });
      const batchResults = await Promise.all(
        batch.map(async (file) => {
          try {
            const img = await fileToImage(file);
            const faces = await faceapi.detectAllFaces(img, faceOpts).withFaceLandmarks(true).withAgeAndGender().withFaceDescriptors();
            return { file, faces };
          } catch {
            return { file, faces: [] };
          }
        })
      );
      for (const { file, faces } of batchResults) {
        if (faces.length === 0) {
          rejections.no_face_detected++;
          continue;
        }
        if (faces.length !== 1) {
          rejections.multiple_people++;
          continue;
        }
        const face = faces[0];
        const gender = face.gender === "male" || face.gender === "female" ? face.gender : null;
        if (!gender || (face.genderProbability ?? 0) < 0.7) {
          rejections.low_gender_confidence++;
          continue;
        }
        const box = face.detection?.box;
        const iw = face.detection?.imageWidth ?? 1;
        const ih = face.detection?.imageHeight ?? 1;
        const faceAreaRatio = box ? box.width * box.height / (iw * ih) : 0;
        preCandidates.push({
          file,
          gender,
          age: typeof face.age === "number" ? face.age : 25,
          detectionScore: face.detection?.score ?? 0.5,
          genderProbability: face.genderProbability ?? 0,
          faceAreaRatio,
          faceDescriptor: face.descriptor
        });
      }
      processed += batch.length;
    }
  }
  const candidates = [];
  if (needsFaceDetection && pose) {
    for (let i = 0; i < preCandidates.length; i++) {
      onProgress?.({
        phase: "scoring",
        message: `Scoring poses ${i + 1} of ${preCandidates.length}...`,
        current: i + 1,
        total: preCandidates.length
      });
      const assessment = await getPoseAssessment(preCandidates[i].file, pose);
      if (assessment.poseLabel === "multiple_poses") {
        rejections.multiple_people++;
      } else if (assessment.poseLabel === "not_front_facing") {
        rejections.not_front_facing++;
      } else if (assessment.poseLabel === "insufficient_keypoints" || assessment.poseLabel === "shoulder_too_narrow") {
        rejections.no_full_body++;
      }
      candidates.push({ ...preCandidates[i], ...assessment });
    }
  }
  if (candidates.length > 0) {
    console.table(candidates.map((c) => ({
      file: c.file.name,
      gender: c.gender,
      age: Math.round(c.age),
      genderProb: +c.genderProbability.toFixed(3),
      detectionScore: +c.detectionScore.toFixed(3),
      faceAreaRatio: +c.faceAreaRatio.toFixed(4),
      frontScore: +c.frontScore.toFixed(1),
      poseLabel: c.poseLabel,
      poseRank: c.poseRank,
      passesFullBody: c.frontScore >= POSE_FRONT_FACING_MIN_SCORE && c.poseRank > 0,
      passesFaceCloseup: c.frontScore >= POSE_FRONT_FACING_MIN_SCORE
    })));
  }
  const roomCandidates = [];
  if (needsRoomClassifier) {
    onProgress?.({
      phase: "scoring",
      message: `Classifying room photos (${files.length} image${files.length > 1 ? "s" : ""})...`,
      current: 0,
      total: files.length
    });
    const roomDebugRows = [];
    for (let i = 0; i < files.length; i++) {
      const result = await classifyRoom(files[i]);
      roomDebugRows.push({
        file: files[i].name,
        roomType: result.roomType,
        isRoom: result.isRoom,
        confidence: +result.confidence.toFixed(3),
        yoloScore: +result.yoloScore.toFixed(2),
        topLabel: result.label
      });
      if (result.isRoom) {
        roomCandidates.push({
          file: files[i],
          roomType: result.roomType,
          confidence: result.confidence,
          yoloScore: result.yoloScore,
          topLabel: result.label
        });
      }
      onProgress?.({
        phase: "scoring",
        message: `Classifying room photos...`,
        current: i + 1,
        total: files.length
      });
    }
    if (roomDebugRows.length > 0) {
      console.table(roomDebugRows);
    }
  }
  const results = [];
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (needsFaceDetection) {
    for (const gender of ["male", "female"]) {
      const category = gender === "male" ? "male_full_body" : "female_full_body";
      const pool = candidates.filter((c) => c.gender === gender && c.frontScore >= POSE_FRONT_FACING_MIN_SCORE && c.poseRank > 0).sort(
        (a, b) => (
          // Primary: lower rank number = better pose
          a.poseRank - b.poseRank || // Secondary: higher front score
          b.frontScore - a.frontScore || // Tertiary: higher gender confidence
          b.genderProbability - a.genderProbability
        )
      );
      if (pool[0]) {
        const hash = hashFile(pool[0].file);
        results.push({
          category,
          imageId: hash,
          blob: pool[0].file,
          hash,
          confidence: Math.min(0.95, 0.7 + pool[0].genderProbability * 0.2),
          qualityScore: pool[0].poseRank === 1 ? 1 : pool[0].poseRank === 2 ? 0.85 : 0.7,
          source: "local_ai",
          createdAt: now
        });
      }
    }
    for (const gender of ["male", "female"]) {
      const category = gender === "male" ? "male_face_closeup" : "female_face_closeup";
      const pool = candidates.filter((c) => c.gender === gender && c.age >= 13 && c.frontScore >= POSE_FRONT_FACING_MIN_SCORE).sort(
        (a, b) => b.frontScore - a.frontScore || b.faceAreaRatio - a.faceAreaRatio || b.genderProbability - a.genderProbability || b.detectionScore - a.detectionScore
      );
      if (pool[0]) {
        const hash = hashFile(pool[0].file);
        results.push({
          category,
          imageId: hash,
          blob: pool[0].file,
          hash,
          confidence: Math.min(0.95, 0.7 + pool[0].genderProbability * 0.2),
          qualityScore: pool[0].detectionScore,
          source: "local_ai",
          createdAt: now
        });
      }
    }
    const kidByCandidates = {
      kid_boy: candidates.filter((c) => c.age < 13 && c.gender === "male"),
      kid_girl: candidates.filter((c) => c.age < 13 && c.gender === "female")
    };
    for (const [kidGender, kidCandidates] of Object.entries(kidByCandidates)) {
      if (kidCandidates.length === 0) continue;
      const fullBodyCat = kidGender === "kid_boy" ? "kid_boy_full_body" : "kid_girl_full_body";
      const faceCat = kidGender === "kid_boy" ? "kid_boy_face_closeup" : "kid_girl_face_closeup";
      const bodyPool = kidCandidates.filter((c) => c.frontScore >= POSE_FRONT_FACING_MIN_SCORE && c.poseRank > 0).sort((a, b) => a.poseRank - b.poseRank || b.frontScore - a.frontScore);
      const bodyPick = bodyPool[0] ?? [...kidCandidates].sort((a, b) => b.genderProbability - a.genderProbability)[0];
      if (bodyPick) {
        const hash = hashFile(bodyPick.file);
        results.push({
          category: fullBodyCat,
          imageId: hash,
          blob: bodyPick.file,
          hash,
          confidence: 0.75,
          qualityScore: bodyPool[0] ? bodyPick.poseRank === 1 ? 1 : 0.8 : 0.6,
          source: "local_ai",
          createdAt: now
        });
      }
      const facePick = [...kidCandidates].filter((c) => c.frontScore >= POSE_FRONT_FACING_MIN_SCORE).sort(
        (a, b) => b.frontScore - a.frontScore || b.faceAreaRatio - a.faceAreaRatio || b.genderProbability - a.genderProbability || b.detectionScore - a.detectionScore
      )[0];
      if (facePick) {
        const hash = hashFile(facePick.file);
        results.push({
          category: faceCat,
          imageId: hash,
          blob: facePick.file,
          hash,
          confidence: 0.75,
          qualityScore: facePick.detectionScore,
          source: "local_ai",
          createdAt: now
        });
      }
    }
  }
  const TOP_ROOM_COUNT = 5;
  const roomBuckets = /* @__PURE__ */ new Map();
  for (const rc of roomCandidates) {
    if (!roomBuckets.has(rc.roomType)) roomBuckets.set(rc.roomType, []);
    roomBuckets.get(rc.roomType).push(rc);
  }
  for (const bucket of roomBuckets.values()) {
    bucket.sort((a, b) => b.yoloScore - a.yoloScore);
  }
  for (const [roomType, bucket] of roomBuckets) {
    const category = ROOM_TYPE_TO_CATEGORY[roomType];
    if (!category || bucket.length === 0) continue;
    const best = bucket[0];
    const hash = hashFile(best.file);
    results.push({
      category,
      imageId: hash,
      blob: best.file,
      hash,
      confidence: Math.min(0.95, best.confidence),
      qualityScore: best.confidence,
      source: "local_ai",
      createdAt: now
    });
  }
  const toTopRoomCandidate = (rc) => ({
    file: rc.file,
    hash: hashFile(rc.file),
    yoloScore: rc.yoloScore,
    confidence: rc.confidence,
    topLabel: rc.topLabel
  });
  const topRoomCandidates = {
    bedroom: (roomBuckets.get("bedroom") ?? []).slice(0, TOP_ROOM_COUNT).map(toTopRoomCandidate),
    living_room: (roomBuckets.get("living_room") ?? []).slice(0, TOP_ROOM_COUNT).map(toTopRoomCandidate),
    dining_room: (roomBuckets.get("dining_room") ?? []).slice(0, TOP_ROOM_COUNT).map(toTopRoomCandidate)
  };
  const toTopCandidate = (c) => ({
    file: c.file,
    hash: hashFile(c.file),
    age: c.age,
    poseRank: c.poseRank,
    frontScore: c.frontScore,
    genderProbability: c.genderProbability,
    detectionScore: c.detectionScore,
    faceAreaRatio: c.faceAreaRatio
  });
  const adultSort = (a, b) => a.poseRank - b.poseRank || b.frontScore - a.frontScore || b.genderProbability - a.genderProbability;
  const topCandidates = {
    male: candidates.filter((c) => c.gender === "male" && c.age >= 13).sort(adultSort).slice(0, 5).map(toTopCandidate),
    female: candidates.filter((c) => c.gender === "female" && c.age >= 13).sort(adultSort).slice(0, 5).map(toTopCandidate),
    kid_boy: candidates.filter((c) => c.gender === "male" && c.age < 13).sort(adultSort).slice(0, 5).map(toTopCandidate),
    kid_girl: candidates.filter((c) => c.gender === "female" && c.age < 13).sort(adultSort).slice(0, 5).map(toTopCandidate)
  };
  onProgress?.({ phase: "complete", message: "Selection complete." });
  const scanIndex = buildScanIndexFromCandidates(candidates);
  return { assets: results, topCandidates, topRoomCandidates, rejections, scanIndex };
}

// src/tagging.ts
init_errors();
var CONFIDENCE_THRESHOLD = 0.7;
var MAX_SEND = 13;
var FallbackTaggingService = class {
  constructor(api, rateLimit, orgId, sessionId) {
    this.api = api;
    this.rateLimit = rateLimit;
    this.orgId = orgId;
    this.sessionId = sessionId;
  }
  /**
   * Decides whether fallback tagging is needed and runs it if so.
   * Returns the merged (improved) asset list.
   */
  async maybeTag(assets, requiredCategories, force = false) {
    if (!force && !this.shouldTag(assets, requiredCategories)) {
      return assets;
    }
    try {
      this.rateLimit.checkTagging();
    } catch {
      return assets;
    }
    const candidates = this.selectCandidates(assets);
    if (candidates.length === 0) return assets;
    let backendTags;
    try {
      backendTags = await this.callTaggingApi(candidates);
      this.rateLimit.recordTagging();
    } catch (e) {
      console.warn("[personalize-sdk] Fallback tagging failed:", normalizeError(e).message);
      return assets;
    }
    return this.mergeResults(assets, candidates, backendTags);
  }
  // ── Private helpers ────────────────────────────────────────────────────────
  shouldTag(assets, required) {
    if (assets.some((a) => a.confidence < CONFIDENCE_THRESHOLD)) return true;
    const available = new Set(assets.map((a) => a.category));
    if (required.some((c) => !available.has(c))) return true;
    return false;
  }
  selectCandidates(assets) {
    const seen = /* @__PURE__ */ new Set();
    const filtered = assets.filter((a) => {
      if (seen.has(a.hash)) return false;
      seen.add(a.hash);
      return true;
    }).sort((a, b) => a.confidence - b.confidence);
    return filtered.slice(0, MAX_SEND);
  }
  async callTaggingApi(candidates) {
    const formData = new FormData();
    formData.append("orgId", this.orgId);
    formData.append("sessionId", this.sessionId);
    const localCandidates = candidates.map((a) => ({
      imageId: a.imageId,
      candidateTags: [a.category],
      confidence: a.confidence
    }));
    formData.append("localCandidates", JSON.stringify(localCandidates));
    for (const asset of candidates) {
      formData.append("images", asset.blob, `${asset.imageId}.jpg`);
    }
    const response = await this.api.post("/v1/image-tagging", formData);
    return response?.tags ?? [];
  }
  mergeResults(original, sentCandidates, backendTags) {
    if (!backendTags.length) return original;
    const tagMap = new Map(backendTags.map((t) => [t.imageId, t]));
    const updatedMap = /* @__PURE__ */ new Map();
    for (const asset of original) {
      updatedMap.set(`${asset.category}:${asset.imageId}`, asset);
    }
    for (const candidate of sentCandidates) {
      const tag = tagMap.get(candidate.imageId);
      if (!tag) continue;
      const updated = {
        ...candidate,
        category: tag.category,
        confidence: tag.confidence,
        source: original.find((a) => a.imageId === candidate.imageId) ? "merged" : "backend_tagging"
      };
      updatedMap.set(`${tag.category}:${candidate.imageId}`, updated);
    }
    return Array.from(updatedMap.values());
  }
};

// src/mapping.ts
var PRODUCT_TYPE_MAPPING = {
  // Eyewear
  sunglasses: ["male_face_closeup", "female_face_closeup", "kid_boy_face_closeup", "kid_girl_face_closeup"],
  eyeglasses: ["male_face_closeup", "female_face_closeup", "kid_boy_face_closeup", "kid_girl_face_closeup"],
  // Clothing
  mens_clothing: ["male_full_body"],
  womens_clothing: ["female_full_body"],
  kids_clothing: ["kid_boy_full_body", "kid_girl_full_body"],
  // Footwear
  footwear: ["male_full_body", "female_full_body", "kid_boy_full_body", "kid_girl_full_body"],
  // Jewellery
  jewellery: ["female_face_closeup", "male_face_closeup"],
  earrings: ["female_face_closeup", "male_face_closeup"],
  // Bags
  bags: ["female_full_body", "male_full_body"],
  // Makeup
  makeup_lipstick: ["female_face_closeup", "male_face_closeup"],
  makeup_foundation: ["female_face_closeup", "male_face_closeup"],
  makeup_mascara: ["female_face_closeup", "male_face_closeup"],
  // Furniture & decor — requires a room photo of the matching space
  bedroom_furniture: ["room_bedroom"],
  bathroom_furniture: ["room_bathroom"],
  living_room_furniture: ["room_living_room"],
  dining_room_furniture: ["room_dining_room"],
  kitchen_furniture: ["room_kitchen"],
  // home_decor accepts any room type — first available match wins
  home_decor: ["room_bedroom", "room_living_room", "room_dining_room", "room_kitchen", "room_bathroom"]
};
var PRODUCT_NEEDS = {
  sunglasses: "face",
  eyeglasses: "face",
  mens_clothing: "body",
  womens_clothing: "body",
  kids_clothing: "body",
  footwear: "body",
  jewellery: "face",
  earrings: "face",
  bags: "body",
  makeup_lipstick: "face",
  makeup_foundation: "face",
  makeup_mascara: "face",
  bedroom_furniture: "room",
  bathroom_furniture: "room",
  living_room_furniture: "room",
  dining_room_furniture: "room",
  kitchen_furniture: "room",
  home_decor: "room"
};
function resolveCategoryFromGender(productType, gender) {
  const need = PRODUCT_NEEDS[productType];
  if (need === "room") return null;
  const resolvedNeed = need ?? "body";
  const isMale = gender === "male" || gender === "kid_boy";
  if (gender === "kid_boy") return resolvedNeed === "face" ? "kid_boy_face_closeup" : "kid_boy_full_body";
  if (gender === "kid_girl") return resolvedNeed === "face" ? "kid_girl_face_closeup" : "kid_girl_full_body";
  if (isMale) return resolvedNeed === "face" ? "male_face_closeup" : "male_full_body";
  return resolvedNeed === "face" ? "female_face_closeup" : "female_full_body";
}
function getRequiredCategories(productType) {
  return PRODUCT_TYPE_MAPPING[productType] ?? [];
}
function resolveEligibleCategory(productType, availableCategories) {
  const required = getRequiredCategories(productType);
  const available = new Set(availableCategories);
  return required.find((c) => available.has(c)) ?? null;
}
function checkEligibility(productType, summary) {
  if (!productType) {
    return {
      eligible: false,
      reason: "PRODUCT_TYPE_NOT_FOUND",
      availableCategories: summary?.availableCategories ?? []
    };
  }
  const available = summary?.availableCategories ?? [];
  const required = getRequiredCategories(productType);
  const match = resolveEligibleCategory(productType, available);
  if (!match) {
    return {
      eligible: false,
      reason: "REQUIRED_USER_IMAGE_MISSING",
      productType,
      requiredCategory: required[0],
      availableCategories: available
    };
  }
  return { eligible: true, productType, requiredCategory: match };
}

// src/sdk.ts
init_errors();
var PersonalizeSDK = class _PersonalizeSDK {
  constructor(config, orgId, sessionId) {
    // Mutable state
    this.selectedAssets = [];
    this.selectionSummary = null;
    /** v0.2+: full ingest scan for measurement handoff */
    this.scanIndex = [];
    this.currentProductContext = null;
    this.viewMode = "original";
    this.activeAbortController = null;
    /** GCS URLs keyed by asset hash — populated in background after ingestImages() */
    this.profileUrlCache = /* @__PURE__ */ new Map();
    // ── View helpers ────────────────────────────────────────────────────────────
    this.view = {
      showOriginal: () => {
        this.viewMode = "original";
        this.bus.emit("view:changed", { mode: "original" });
        this.analytics.viewChanged("original");
        this.dbg.setViewMode("original");
      },
      showPersonalized: () => {
        this.viewMode = "personalized";
        this.bus.emit("view:changed", { mode: "personalized" });
        this.analytics.viewChanged("personalized");
        this.dbg.setViewMode("personalized");
      },
      toggle: () => {
        const next = this.viewMode === "original" ? "personalized" : "original";
        if (next === "original") this.view.showOriginal();
        else this.view.showPersonalized();
      },
      getMode: () => this.viewMode
    };
    // ── Selection summary ───────────────────────────────────────────────────────
    this.selection = {
      getSummary: () => this.selectionSummary,
      getAssets: () => [...this.selectedAssets],
      /**
       * Override which photo personalize()/personalizeAll() uses for a category, after
       * ingestImages() has already run its own local-AI + LLM selection.
       *
       * Why this exists: personalize() picks a photo purely by category
       * (this.selectedAssets.find(a => a.category === requiredCategory)) with no concept
       * of "which real person" that category's photo belongs to. A caller that has
       * separately resolved identity across MULTIPLE categories/measurements (e.g. an
       * integration doing its own face-cluster-frequency ranking to keep body sizing,
       * face sizing, and try-on all pointing at the same person when a gender bucket
       * contains more than one real person) needs a way to pin the exact blob VTO will
       * use, instead of trusting selectedAssets' independent pick. Without this, VTO
       * could render onto a different person than body/face measurement used, even
       * though both sit under the same gender profile.
       *
       * Uses the same replace-in-place pattern as the existing internal LLM refinement
       * (refineSelectionWithLLM) — just exposed for external callers. Safe to call
       * multiple times; each call for the same category replaces the prior override.
       */
      override: (category, blob, hash) => {
        const resolvedHash = hash ?? `override-${category}-${blob.size}-${blob.lastModified ?? Date.now()}`;
        const idx = this.selectedAssets.findIndex((a) => a.category === category);
        const asset = {
          category,
          imageId: resolvedHash,
          blob,
          hash: resolvedHash,
          confidence: 1,
          qualityScore: idx >= 0 ? this.selectedAssets[idx].qualityScore : 1,
          source: "merged",
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        if (idx >= 0) {
          this.selectedAssets[idx] = asset;
        } else {
          this.selectedAssets.push(asset);
        }
        if (this.selectionSummary && !this.selectionSummary.availableCategories.includes(category)) {
          this.selectionSummary = {
            ...this.selectionSummary,
            availableCategories: [...this.selectionSummary.availableCategories, category],
            missingCategories: this.selectionSummary.missingCategories.filter((c) => c !== category)
          };
        }
        this.dbg.log("selection_override", { category, hash: resolvedHash });
      }
    };
    /** v0.2+: measurement handoff — cluster + body/face shortlists from scanIndex (no re-inference). */
    this.measurement = {
      getScanIndex: () => [...this.scanIndex],
      cluster: () => clusterScanIndex(this.scanIndex),
      /** Best front+side pair for body sizing from the scan index (no re-inference).
       *  Replaces the server-side /select round-trip. */
      getBodyPair: (gender) => selectBodyPair(this.scanIndex, gender),
      getPhotoShortlists: (options) => {
        const profileHashes = { ...options?.profileHashes ?? {} };
        if (!Object.keys(profileHashes).length) {
          const mapCat = {
            male_full_body: "male",
            male_face_closeup: "male",
            female_full_body: "female",
            female_face_closeup: "female",
            kid_boy_full_body: "kid_boy",
            kid_boy_face_closeup: "kid_boy",
            kid_girl_full_body: "kid_girl",
            kid_girl_face_closeup: "kid_girl"
          };
          for (const asset of this.selectedAssets) {
            const key = mapCat[asset.category];
            if (key && !profileHashes[asset.hash]) profileHashes[asset.hash] = key;
          }
        }
        return pickMeasurementShortlists(this.scanIndex, {
          ...options,
          profileHashes
        });
      },
      prepare: (options) => this.measurement.getPhotoShortlists(options)
    };
    // ── Product ─────────────────────────────────────────────────────────────────
    this.product = {
      getContext: () => this.currentProductContext,
      refreshContext: (overrides) => this.resolveProduct(overrides)
    };
    // ── Cache ───────────────────────────────────────────────────────────────────
    this.cache = {
      clearProfile: () => this.cacheService.clearProfile(this.orgId),
      clearSelection: () => this.cacheService.clearSelection(),
      clearPersonalization: () => this.cacheService.clearPersonalization(),
      clearAll: () => this.cacheService.clearAll()
    };
    // ── Debug ───────────────────────────────────────────────────────────────────
    this.debug = {
      getState: () => this.dbg.getState()
    };
    this.config = config;
    this.orgId = orgId;
    this.sessionId = sessionId;
    this.bus = new EventBus();
    this.auth = new AuthService(config);
    this.api = new ApiClient(this.auth);
    this.cacheService = new CacheService({
      maxResultCount: config.cache.maxResultCount,
      maxResultBytes: config.cache.maxResultBytes
    });
    this.rateLimit = new RateLimitService(config.rateLimit);
    this.analytics = new AnalyticsService(config.analytics, orgId, sessionId);
    this.dbg = new DebugService(config.debug);
    this.productCtx = new ProductContextService(config.product, this.api);
    this.personalizationSvc = new PersonalizationService(
      this.api,
      this.cacheService,
      config,
      this.analytics,
      this.bus,
      orgId
    );
    this.taggingSvc = new FallbackTaggingService(this.api, this.rateLimit, orgId, sessionId);
  }
  // ── Static factory ──────────────────────────────────────────────────────────
  static async init(config) {
    const resolved = resolveConfig(config);
    const orgId = getOrgId(resolved) ?? "unknown";
    const sessionId = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return new _PersonalizeSDK(resolved, orgId, sessionId);
  }
  // ── Image ingestion + selection ─────────────────────────────────────────────
  async ingestImages(fileList, onProgress) {
    const fileCount = fileList?.length ?? 0;
    this.analytics.uploadStarted(fileCount);
    this.bus.emit("upload:started", { fileCount });
    this.dbg.log("ingest_images", { fileCount });
    let assets;
    let topCandidates;
    let topRoomCandidates;
    let scanIndex = [];
    let selectionRejections = {
      no_face_detected: 0,
      multiple_people: 0,
      low_gender_confidence: 0,
      not_front_facing: 0,
      no_full_body: 0
    };
    try {
      const output = await selectImages(
        fileList,
        (p) => {
          onProgress?.(p);
          this.bus.emit("selection:started", { fileCount });
        },
        this.config.personalizationMode
      );
      assets = output.assets;
      topCandidates = output.topCandidates;
      topRoomCandidates = output.topRoomCandidates;
      scanIndex = output.scanIndex ?? [];
      selectionRejections = output.rejections;
    } catch (e) {
      const err = normalizeError(e);
      this.bus.emit("upload:failed", { error: err.message });
      this.bus.emit("error", err);
      throw err;
    }
    const allCategories = [
      // Person — fashion try-on
      "male_full_body",
      "female_full_body",
      "kid_boy_full_body",
      "kid_girl_full_body",
      "male_face_closeup",
      "female_face_closeup",
      "kid_boy_face_closeup",
      "kid_girl_face_closeup",
      // Room — furniture & home decor try-on
      "room_bedroom",
      "room_living_room",
      "room_dining_room",
      "room_kitchen",
      "room_bathroom"
    ];
    let taggedAssets = await this.taggingSvc.maybeTag(assets, allCategories);
    taggedAssets = await this.refineSelectionWithLLM(taggedAssets, topCandidates);
    taggedAssets = await this.refineRoomsWithLLM(taggedAssets, topRoomCandidates);
    this.selectedAssets = taggedAssets;
    this.scanIndex = scanIndex;
    const available = [...new Set(taggedAssets.map((a) => a.category))];
    const missing = allCategories.filter((c) => !available.includes(c));
    const rejectionReasons = Object.entries(selectionRejections).filter(([, count]) => count > 0).map(([reason, count]) => ({ reason, count }));
    this.selectionSummary = {
      availableCategories: available,
      missingCategories: missing,
      totalUploaded: fileCount,
      totalSelected: taggedAssets.length,
      rejectionReasons,
      scanIndexCount: scanIndex.length
    };
    try {
      const { scanIndexSaved } = await this.cacheService.saveProfile(
        this.orgId,
        taggedAssets,
        Object.fromEntries(this.profileUrlCache),
        this.config.cache.selectionTtlMs,
        scanIndex
      );
      this.dbg.log("profile_saved", {
        count: taggedAssets.length,
        scanIndexCount: scanIndexSaved ? scanIndex.length : 0
      });
    } catch (e) {
      const err = normalizeError(e);
      console.warn("[personalize-sdk] Failed to persist profile to IndexedDB:", e);
      this.dbg.log("profile_save_failed", { error: err.message });
    }
    this.analytics.selectionCompleted(fileCount, assets.length, available);
    this.bus.emit("upload:completed", { fileCount, validCount: assets.length });
    this.bus.emit("selection:completed", this.selectionSummary);
    this.dbg.setSelectionSummary(this.selectionSummary, null);
    return this.selectionSummary;
  }
  // ── Profile restore ─────────────────────────────────────────────────────────
  /**
   * Restore a previously selected profile from cache.
   * Call this on page load — if a cached profile exists, the user can skip
   * the upload step entirely and go straight to personalization.
   *
   * Returns the SelectionSummary if a valid cached profile was found,
   * or null if no cache exists / cache has expired.
   */
  async restoreProfile() {
    try {
      const cached = await this.cacheService.loadProfile(this.orgId);
      if (!cached || cached.assets.length === 0) return null;
      this.selectedAssets = cached.assets;
      this.scanIndex = cached.scanIndex ?? [];
      const allCategories = [
        "male_full_body",
        "female_full_body",
        "kid_boy_full_body",
        "kid_girl_full_body",
        "male_face_closeup",
        "female_face_closeup",
        "kid_boy_face_closeup",
        "kid_girl_face_closeup",
        "room_bedroom",
        "room_living_room",
        "room_dining_room",
        "room_kitchen",
        "room_bathroom"
      ];
      const available = [...new Set(cached.assets.map((a) => a.category))];
      const missing = allCategories.filter((c) => !available.includes(c));
      this.selectionSummary = {
        availableCategories: available,
        missingCategories: missing,
        totalUploaded: 0,
        totalSelected: cached.assets.length,
        rejectionReasons: [],
        scanIndexCount: this.scanIndex.length
      };
      this.dbg.setSelectionSummary(this.selectionSummary, null);
      this.bus.emit("selection:completed", this.selectionSummary);
      this.dbg.log("profile_restored", { categories: available });
      return this.selectionSummary;
    } catch (e) {
      const err = normalizeError(e);
      console.warn("[personalize-sdk] Failed to restore profile from IndexedDB:", e);
      this.dbg.log("profile_restore_failed", { error: err.message });
      return null;
    }
  }
  // ── Product context ─────────────────────────────────────────────────────────
  async resolveProduct(overrides) {
    let ctx;
    try {
      ctx = await this.productCtx.getContext(overrides);
    } catch (e) {
      const err = normalizeError(e);
      this.bus.emit("product:failed", { error: err.message });
      throw err;
    }
    this.currentProductContext = ctx;
    this.bus.emit("product:resolved", ctx);
    this.dbg.setProductContext(ctx);
    return ctx;
  }
  // ── Eligibility ─────────────────────────────────────────────────────────────
  async getEligibility(productType) {
    const type = productType ?? this.currentProductContext?.productType;
    const result = checkEligibility(type, this.selectionSummary);
    this.dbg.setEligibility(result);
    if (result.eligible) {
      this.bus.emit("eligibility:eligible", result);
    } else {
      this.bus.emit("eligibility:ineligible", result);
    }
    return result;
  }
  // ── Single-product personalization ─────────────────────────────────────────
  async personalize(opts) {
    const { imageUrl, productType, gender, category, productId } = opts;
    const ctx = await this.resolveProduct({ imageUrl, productType, productId });
    let requiredCategory;
    if (category === "furniture") {
      const eligibility = await this.getEligibility(ctx.productType);
      if (!eligibility.eligible) {
        throw normalizeError(new Error(`Product not eligible for personalization: ${eligibility.reason}`));
      }
      requiredCategory = eligibility.requiredCategory;
    } else {
      if (!gender) {
        throw normalizeError(new Error(`gender is required for category "${category}"`));
      }
      const resolvedCategory = resolveCategoryFromGender(ctx.productType, gender);
      requiredCategory = resolvedCategory ?? (gender === "male" ? "male_full_body" : "female_full_body");
      const hasCategory = this.selectionSummary?.availableCategories.includes(requiredCategory);
      if (!hasCategory) {
        throw normalizeError(new Error(
          `No ${requiredCategory} photo found. Upload a ${gender} photo first.`
        ));
      }
    }
    const asset = this.selectedAssets.find((a) => a.category === requiredCategory);
    if (!asset) {
      throw normalizeError(new Error(`No asset found for category ${requiredCategory}`));
    }
    const productKey = `${ctx.image.imageUrl}:${ctx.productType}`;
    try {
      this.rateLimit.checkPersonalization(productKey);
    } catch (e) {
      this.analytics.rateLimitedClient();
      this.bus.emit("personalization:rate_limited", { reason: "client_rate_limit" });
      throw e;
    }
    const cfg = this.config.rateLimit.personalization;
    if (cfg?.singleFlight) {
      const inFlight = this.rateLimit.getInFlight(productKey);
      if (inFlight) return inFlight;
    }
    this.activeAbortController = new AbortController();
    if (opts.abortSignal) {
      opts.abortSignal.addEventListener("abort", () => this.activeAbortController?.abort());
    }
    const promise = this.personalizationSvc.personalize({
      userImage: asset.blob,
      userImageUrl: this.profileUrlCache.get(asset.hash),
      userImageHash: asset.hash,
      userImageCategory: asset.category,
      productImageUrl: ctx.image.imageUrl,
      productImageHash: ctx.image.imageUrl,
      productType: ctx.productType,
      category,
      productId: ctx.productId,
      abortSignal: this.activeAbortController.signal
    });
    this.rateLimit.registerInFlight(productKey, promise);
    this.rateLimit.recordPersonalization(productKey);
    this.dbg.setPersonalizationState("creating_job");
    const startedAt = Date.now();
    const slowHandle = setTimeout(() => {
      this.bus.emit("personalization:slow", { elapsedMs: Date.now() - startedAt });
    }, this.config.slowThresholdMs);
    try {
      const result = await promise;
      clearTimeout(slowHandle);
      this.viewMode = "personalized";
      this.bus.emit("view:changed", { mode: "personalized" });
      this.bus.emit("personalization:all_completed", { count: 1 });
      this.dbg.setPersonalizationState("personalized", result.jobId);
      return result;
    } catch (e) {
      clearTimeout(slowHandle);
      const err = normalizeError(e);
      this.dbg.setPersonalizationState("failed", null, err.message);
      this.analytics.personalizationFailed(err.message, err.code);
      this.bus.emit("personalization:failed", { error: err.message, code: err.code });
      this.bus.emit("personalization:all_completed", { count: 1 });
      this.bus.emit("error", err);
      throw err;
    } finally {
      this.activeAbortController = null;
    }
  }
  // ── Batch personalization ───────────────────────────────────────────────────
  async personalizeAll(products, onResult) {
    const batchStartedAt = Date.now();
    const slowHandle = setTimeout(() => {
      this.bus.emit("personalization:slow", { elapsedMs: Date.now() - batchStartedAt });
    }, this.config.slowThresholdMs);
    const results = await Promise.allSettled(
      products.map(async (p) => {
        let requiredCategory;
        if (p.category === "furniture") {
          const eligibility = checkEligibility(p.productType, this.selectionSummary);
          if (!eligibility.eligible) {
            const r = { productId: p.productId, status: "ineligible", reason: eligibility.reason };
            onResult?.(r);
            return r;
          }
          requiredCategory = eligibility.requiredCategory;
        } else {
          if (!p.gender) {
            const r = { productId: p.productId, status: "failed", error: `gender is required for category "${p.category}"` };
            onResult?.(r);
            return r;
          }
          const resolvedCategory = resolveCategoryFromGender(p.productType, p.gender);
          requiredCategory = resolvedCategory ?? (p.gender === "male" ? "male_full_body" : "female_full_body");
          const hasCategory = this.selectionSummary?.availableCategories.includes(requiredCategory);
          if (!hasCategory) {
            const r = { productId: p.productId, status: "ineligible", reason: "REQUIRED_USER_IMAGE_MISSING" };
            onResult?.(r);
            return r;
          }
        }
        const asset = this.selectedAssets.find((a) => a.category === requiredCategory);
        if (!asset) {
          const r = { productId: p.productId, status: "ineligible", reason: "REQUIRED_USER_IMAGE_MISSING" };
          onResult?.(r);
          return r;
        }
        try {
          const result = await this.personalizationSvc.personalize({
            userImage: asset.blob,
            userImageUrl: this.profileUrlCache.get(asset.hash),
            userImageHash: asset.hash,
            userImageCategory: asset.category,
            productImageUrl: p.imageUrl,
            productImageHash: p.imageUrl,
            productType: p.productType,
            category: p.category,
            productId: p.productId
          });
          const r = {
            productId: p.productId,
            status: "completed",
            imageUrl: result.imageUrl,
            cacheHit: result.cacheHit,
            jobId: result.jobId
          };
          onResult?.(r);
          return r;
        } catch (e) {
          const r = {
            productId: p.productId,
            status: "failed",
            error: normalizeError(e).message
          };
          onResult?.(r);
          return r;
        }
      })
    );
    clearTimeout(slowHandle);
    const mapped = results.map(
      (r) => r.status === "fulfilled" ? r.value : { productId: "unknown", status: "failed", error: String(r.reason) }
    );
    this.bus.emit("personalization:all_completed", { count: mapped.length });
    return mapped;
  }
  // ── Events ──────────────────────────────────────────────────────────────────
  on(event, handler) {
    return this.bus.on(event, handler);
  }
  off(event, handler) {
    this.bus.off(event, handler);
  }
  // ── Cancel + Reset ───────────────────────────────────────────────────────────
  // GCS profile pre-upload removed in v0.3.4 (zero-retention shopper input compliance).
  // ── Private: LLM profile refinement ────────────────────────────────────────
  /**
   * Optionally refine the local-AI selection using the Gennoctua LLM picker.
   * Compresses top-5 candidates per category to 512px, sends to /api/profile/select,
   * and swaps out any asset where the LLM found a better pick.
   * Falls back silently to the original assets on any error or timeout.
   */
  async refineSelectionWithLLM(assets, topCandidates) {
    const hasAnyCandidates = Object.values(topCandidates).some((arr) => arr.length > 0);
    if (!hasAnyCandidates) return assets;
    try {
      const compress = (file) => new Promise((resolve, reject) => {
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);
        img.onload = () => {
          URL.revokeObjectURL(objectUrl);
          const maxSide = 512;
          const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
          const w = Math.max(1, Math.round(img.naturalWidth * scale));
          const h = Math.max(1, Math.round(img.naturalHeight * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.8));
        };
        img.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("compress failed"));
        };
        img.src = objectUrl;
      });
      const idToCandidate = /* @__PURE__ */ new Map();
      const buildPayload = async (cat, gender) => {
        const result = [];
        for (let i = 0; i < topCandidates[cat].length; i++) {
          const c = topCandidates[cat][i];
          const id = `${cat}_${i}`;
          idToCandidate.set(id, c);
          const imageDataUrl = await compress(c.file).catch(() => "");
          if (!imageDataUrl) continue;
          result.push({
            id,
            imageDataUrl,
            poseScore: c.poseRank,
            faceCount: 1,
            photoName: c.file.name,
            detectedGender: gender,
            detectedAge: Math.round(c.age)
          });
        }
        return result;
      };
      const [male, female, kid_boy, kid_girl] = await Promise.all([
        buildPayload("male", "male"),
        buildPayload("female", "female"),
        buildPayload("kid_boy", "male"),
        buildPayload("kid_girl", "female")
      ]);
      const llmResult = await this.api.selectProfilesWithLLM({ categories: { male, female, kid_boy, kid_girl } });
      if (llmResult.skipped) return assets;
      const updatedAssets = [...assets];
      for (const [catKey, selectedId] of Object.entries(llmResult.selected)) {
        if (!selectedId) continue;
        const candidate = idToCandidate.get(selectedId);
        if (!candidate) continue;
        const newHash = candidate.hash;
        const targetCategories = catKey === "kid_boy" ? ["kid_boy_full_body", "kid_boy_face_closeup"] : catKey === "kid_girl" ? ["kid_girl_full_body", "kid_girl_face_closeup"] : catKey === "male" ? ["male_full_body", "male_face_closeup"] : ["female_full_body", "female_face_closeup"];
        for (const targetCat of targetCategories) {
          const idx = updatedAssets.findIndex((a) => a.category === targetCat);
          if (idx === -1) continue;
          if ((targetCat === "male_full_body" || targetCat === "female_full_body" || targetCat === "kid_boy_full_body" || targetCat === "kid_girl_full_body") && candidate.poseRank === 0) {
            continue;
          }
          updatedAssets[idx] = {
            ...updatedAssets[idx],
            imageId: newHash,
            blob: candidate.file,
            hash: newHash,
            source: "merged"
          };
        }
      }
      this.dbg.log("llm_profile_refinement_ok", { model: llmResult.model });
      return updatedAssets;
    } catch (e) {
      const err = normalizeError(e);
      this.dbg.log("llm_profile_refinement_failed", { error: err.message, details: err.details });
      return assets;
    }
  }
  // ── Private: LLM room refinement ───────────────────────────────────────────
  /**
   * Optionally refine the YOLO room selection using the Gennoctua LLM room picker.
   * Compresses top-5 candidates per room type to 512px, sends to /api/room/select,
   * and swaps out any asset where the LLM found a better pick.
   * Falls back silently to the original YOLO picks on any error or timeout.
   */
  async refineRoomsWithLLM(assets, topRoomCandidates) {
    const hasAnyCandidates = topRoomCandidates.bedroom.length > 0 || topRoomCandidates.living_room.length > 0 || topRoomCandidates.dining_room.length > 0;
    if (!hasAnyCandidates) return assets;
    try {
      const compress = (file) => new Promise((resolve, reject) => {
        const img = new Image();
        const objectUrl = URL.createObjectURL(file);
        img.onload = () => {
          URL.revokeObjectURL(objectUrl);
          const scale = Math.min(1, 512 / Math.max(img.width, img.height));
          const w = Math.round(img.width * scale);
          const h = Math.round(img.height * scale);
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        };
        img.onerror = () => {
          URL.revokeObjectURL(objectUrl);
          reject(new Error("compress failed"));
        };
        img.src = objectUrl;
      });
      const idToFile = /* @__PURE__ */ new Map();
      const buildPayload = async (roomKey) => {
        const result = [];
        for (let i = 0; i < topRoomCandidates[roomKey].length; i++) {
          const c = topRoomCandidates[roomKey][i];
          const id = `${roomKey}_${i}`;
          idToFile.set(id, c.file);
          const imageDataUrl = await compress(c.file).catch(() => "");
          if (!imageDataUrl) continue;
          result.push({ id, imageDataUrl, yoloScore: c.yoloScore, topLabel: c.topLabel });
        }
        return result;
      };
      const [bedroom, living_room, dining_room] = await Promise.all([
        buildPayload("bedroom"),
        buildPayload("living_room"),
        buildPayload("dining_room")
      ]);
      const llmResult = await this.api.selectRoomsWithLLM({ categories: { bedroom, living_room, dining_room } });
      if (llmResult.skipped) return assets;
      const updatedAssets = [...assets];
      const roomKeyToCategory = {
        bedroom: "room_bedroom",
        living_room: "room_living_room",
        dining_room: "room_dining_room"
      };
      for (const [roomKey, selectedId] of Object.entries(llmResult.selected)) {
        const targetCat = roomKeyToCategory[roomKey];
        if (!selectedId) {
          if (topRoomCandidates[roomKey].length > 0) {
            const idx2 = updatedAssets.findIndex((a) => a.category === targetCat);
            if (idx2 !== -1) updatedAssets.splice(idx2, 1);
          }
          continue;
        }
        const file = idToFile.get(selectedId);
        if (!file) continue;
        const idx = updatedAssets.findIndex((a) => a.category === targetCat);
        if (idx === -1) continue;
        const newHash = `${file.name}-${file.size}-${file.lastModified}`;
        updatedAssets[idx] = {
          ...updatedAssets[idx],
          imageId: newHash,
          blob: file,
          hash: newHash,
          source: "merged"
        };
      }
      this.dbg.log("llm_room_refinement_ok", { model: llmResult.model });
      return updatedAssets;
    } catch (e) {
      this.dbg.log("llm_room_refinement_failed", { error: normalizeError(e).message });
      return assets;
    }
  }
  cancel() {
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.bus.emit("personalization:cancelled", {});
  }
  reset() {
    this.cancel();
    this.selectedAssets = [];
    this.selectionSummary = null;
    this.scanIndex = [];
    this.profileUrlCache.clear();
    this.currentProductContext = null;
    this.viewMode = "original";
    this.rateLimit.reset();
    this.dbg.setProductContext(null);
    this.dbg.setSelectionSummary(null, null);
    this.dbg.setEligibility(null);
    this.dbg.setPersonalizationState("idle");
    void this.cacheService.clearProfile(this.orgId).catch((err) => {
      console.warn("[personalize-sdk] Failed to clear cached profile:", err);
    });
  }
};
var Personalize = {
  init: PersonalizeSDK.init
};

// src/index.ts
init_errors();

exports.DEFAULT_ROOM_MODEL_URL = DEFAULT_ROOM_MODEL_URL;
exports.Personalize = Personalize;
exports.PersonalizeSDK = PersonalizeSDK;
exports.classifyRoom = classifyRoom;
exports.resetRoomClassifier = resetRoomClassifier;
exports.selectBodyPair = selectBodyPair;
//# sourceMappingURL=index.cjs.map
//# sourceMappingURL=index.cjs.map