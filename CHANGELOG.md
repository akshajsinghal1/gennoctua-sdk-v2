# Changelog

## [0.3.5] — 2026-12-04

### Added & Fixed (Universal 30-Day Device Byte Cache + Signed-URL Compatibility)
- **Universal try-on output byte caching (`CacheService`):** `personalize()` / `personalizeAll()` now persist completed try-on result images as Safari-safe `ArrayBuffer` bytes in IndexedDB (`personalized_results`), returning instant `blob:` URLs on repeat visits for up to **30 days** even after our 24-hour server output copy expires. Every frontend using the SDK (`demo.gennoctua.com`, custom sites, Shopify) gets this automatically.
- **True LRU & Quota Protection:** Enforces configurable caps (default **200 try-ons** and **75 MB** total), updates `lastUsedAt` on cache hits, and runs up to 4 progressive 25% eviction retries on `QuotaExceededError` so new try-on results always save cleanly.
- **Signed URL preservation (`src/personalization.ts`):** Stop stripping query parameters on completed `result_url` values so private signed URLs (e.g. `?X-Goog-Signature=...`) and proxy URLs work cleanly without corruption.
- **30-day default retention:** Default `resultTtlMs` and `selectionTtlMs` increased to 30 days; URL-only legacy cache entries older than 23 h automatically expire instead of returning dead server links.
- Fixed missing `ProductType` type import in `src/personalization.ts` so `tsc --noEmit` passes cleanly.

---

## [0.3.4] — 2026-12-04

### Changed (Privacy & Zero-Retention Compliance)
- Removed background pre-uploading of shopper profile photos to `/api/uploads/user-image` on ingest and profile restore. Shopper photos now stay strictly in local IndexedDB on the shopper's device and are sent directly with `/api/tryon/submit`, eliminating unreferenced public GCS uploads.

---

## [0.3.3] — 2026-12-03

### Fixed
- **Safari / iOS IndexedDB profile persistence (`restoreProfile()`):**
  - Serialize `SelectedImageAsset.blob` and `ScanIndexEntry.blob` as `ArrayBuffer` bytes (with MIME type + filename metadata) before writing to IndexedDB, and reconstruct `Blob`/`File` on read — fixes Safari/iOS WebKit failing silently when storing `Blob`/`File` objects directly in IndexedDB. Fully backwards-compatible with existing `v0.3.2` native-`Blob` records.
  - `await cacheService.saveProfile()` before `ingestImages()` resolves, emits `selection:completed`, or starts background GCS uploads, and resolve IndexedDB write helpers on `tx.oncomplete` (instead of `req.onsuccess`) so immediate page navigation cannot abort an uncommitted write.
  - Automatically retry saving the selected profile assets without `scanIndex` if a large multi-photo batch hits IndexedDB storage quota.
  - Make `updateProfileUrls()` an atomic single-transaction read-modify-write so parallel background uploads cannot clobber each other.
  - Log IndexedDB save, restore, URL-update, and clear errors via `console.warn` and `dbg.log` instead of silently swallowing them.

---

## [0.3.2] — 2026-08-24

### Added
- **`sdk.selection.override(category, blob, hash?)`** — pin the exact photo `personalize()`/`personalizeAll()` uses for a category, bypassing the SDK's own independent `selectedAssets` pick. For integrations that separately resolve identity across body sizing, face sizing, and VTO (e.g. a face-cluster-frequency ranking when a gender bucket contains more than one real person) — without this, VTO could render onto a different person than body/face measurement used, even though both sit under the same gender profile.

---

## [0.3.1] — 2026-08-14

### Fixed
- **Side detection** — detect a profile by edge-on shoulder ratio (shoulder-width / torso-height &lt; 0.45), not the front-facing label. A real side scores in the "angled" band, so the label missed it and `sideRank` never fired.

---

## [0.3.0] — 2026-08-14

### Added
- **SDK-side front + side pairing:** `sdk.measurement.getBodyPair(gender)` and exported `selectBodyPair(scanIndex, gender)` → best front + side for the `measure_fs` sizing method (no `/api/select` round-trip, no second ML pass)
- Per-photo **`armsAway`** (arm abduction ≥ 5°) and **`sideRank`** (side + full-body standing) on every `scanIndex` entry
- `BodyPairResult` type: `{ front, side, frontOk, sideOk, reasons, candidates, action }`

### Unchanged
- Profile selection, VTO, v0.2 measurement shortlists — same API surface

---

## [0.2.1] — 2026-08-10

### Fixed
- Load **`faceRecognitionNet`** before `.withFaceDescriptors()` during ingest — fixes `FaceRecognitionNet - load model before inference` on v0.2.0

---

## [0.2.0] — 2026-08-07

### Added
- **Measurement handoff (P2 prep):** `sdk.measurement.getScanIndex()`, `cluster()`, `getPhotoShortlists()`, `prepare()`
- **`scanIndex`** persisted during `ingestImages()` — face + pose scores for every solo person photo (no second ML pass)
- Face **descriptors** during ingest for identity clustering
- `SelectionSummary.scanIndexCount` field

### Unchanged (existing prod sites on `@9687b9e` / v0.1.x)
- Profile selection, VTO, room classification, LLM refinement — same API surface

### Not in this release (planned v0.3+)
- Automatic **front + side** pairing for `measure_fs` body sizing API
- Server-side sizing POST from SDK

---

## [0.1.0] — prior

- Initial web SDK: ingest, profile selection, HyperPersona VTO, room photos
