# webblackbox

## 0.7.2

### Patch Changes

- fa72518: Limit metadata-only console and exception events to typed fields and sanitized source locations. Omit remote object previews, exception descriptions and raw stack traces.
- af5491a: Capture page diagnostics and optional DOM screenshots in store Full sessions, show the supported coverage, and report startup failures when page access or a required debugger is unavailable.
- c922f2b: Mask sensitive nodes before rendering Lite screenshots and reject unverified images when masking is required.
- 93bb976: Reject exports that cannot fit any events, report the range of size-limited archives and keep the original session available for retry.
- dd79ddf: Preserve queued events and media across storage failures, resume partially committed SDK batches, and reject incomplete exports when writes keep failing.
- 681bac8: Flush navigation clicks and submissions before a page unloads. Drain queued page requests, console messages, and exceptions on stop while excluding later input from the recording.
- 4ca8611: Anchor delayed and repeated exports to the recorded stop time, including sessions stopped in a different browser context.
- Updated dependencies [fa72518]
- Updated dependencies [c922f2b]
- Updated dependencies [d522e07]
- Updated dependencies [93bb976]
- Updated dependencies [dd79ddf]
- Updated dependencies [4ca8611]
  - @webblackbox/recorder@0.7.2
  - @webblackbox/pipeline@0.8.1

## 0.7.1

### Patch Changes

- 367f24d: Preserve explicit fetch and XHR cancellations in Lite archives so that the Player opens at an actionable failure first.
- 482a457: - Enforce tab, frame, keyboard and network capture policies in the extension and recorder. Encrypted exports protect page titles, and the Player checks encryption before sending an upload.
  - Recover stopped and interrupted recordings from encrypted local storage, apply their retention deadlines, and keep the source when a download is canceled. Existing recordings and annotations migrate on upgrade.
  - Preserve events across failed chunk writes, track shared blob ownership atomically, and resolve time-range queries for new and older archives containing out-of-order events.
  - Expose the pipeline storage API through `@webblackbox/pipeline/storage`. Chrome release builds now produce separate store-safe and developer packages with a managed policy schema.
  - Delete expired shares at the end of their retention period and persist denied-access audits before sending the response.
- 2281247: Keep response and failure events attached to the correct request when a page reuses an XMLHttpRequest.
- Updated dependencies [367f24d]
- Updated dependencies [482a457]
  - @webblackbox/recorder@0.7.1
  - @webblackbox/protocol@0.7.1
  - @webblackbox/pipeline@0.8.0

## 0.7.0

### Minor Changes

- 1fa66d0: Harden archive reading and the share server.
  - Encrypted archives now encrypt `integrity/hashes.json`. Readers refuse an encrypted archive whose hash list or any session-content entry is missing from the encryption map, so encrypted archives written by earlier versions can no longer be opened, and earlier readers cannot open encrypted archives written by this version.
  - Readers enforce a decompression budget (64 MiB per entry or decoded event chunk, 1 GiB total by default; override with `limits`) and stop inflating an entry as soon as it outgrows its declared size. The exporter refuses to write archives over the same budget, and `maxArchiveBytes` is capped at 1 GiB.
  - The pipeline no longer gives overlapping chunk finalizes the same chunk id, which made storage overwrite a chunk and lose its events, and keeps buffered events when encoding a chunk fails.
  - The share server rejects unknown `Host` headers with `421` (configure `WEBBLACKBOX_SHARE_ALLOWED_HOSTS`; loopback names are accepted on any port), rejects cross-site uploads and revokes with `403`, takes `X-Forwarded-Proto` into account only when `WEBBLACKBOX_TRUST_X_FORWARDED_FOR` is set, and rejects plaintext or incompletely encrypted uploads before decoding them.

### Patch Changes

- Updated dependencies [1fa66d0]
  - @webblackbox/protocol@0.7.0
  - @webblackbox/pipeline@0.7.0
  - @webblackbox/recorder@0.7.0

## 0.6.0

### Minor Changes

- Added the Lite SDK `includeScreenRecordings` export option so browser exports can include or exclude captured recording artifacts independently.

### Patch Changes

- Updated dependencies
  - @webblackbox/pipeline@0.6.0
  - @webblackbox/protocol@0.6.0
  - @webblackbox/recorder@0.6.0

## 0.5.0

### Minor Changes

- Rolled up the post-0.4.5 browser SDK privacy defaults: lite capture keeps screenshots off by default, avoids raw input/local-storage values, counts storage identifiers only, and sanitizes URLs and targets before capture.
- Threaded capture policy through the browser SDK export path, including real-user encryption enforcement, trusted plaintext exemption checks, and allowlisted captured network headers.

### Patch Changes

- Updated dependencies
  - @webblackbox/pipeline@0.5.0
  - @webblackbox/protocol@0.5.0
  - @webblackbox/recorder@0.5.0

## 0.4.5

### Patch Changes

- Kept injected lite capture hooks inactive until recording starts, then synced active state and body-capture limits through start/stop to reduce page overhead outside capture.
- Reduced full-mode page-thread sampling by throttling pointer tracking, skipping duplicate top-level performance capture, and timeboxing screenshot capture work.
- Updated dependencies
  - @webblackbox/pipeline@0.4.5
  - @webblackbox/protocol@0.4.5
  - @webblackbox/recorder@0.4.5

## 0.4.4

### Patch Changes

- No browser SDK runtime changes shipped in this release. The version bump keeps the package aligned with the Player timeline and marker fixes in the 0.4.4 workspace release.
- Updated dependencies
  - @webblackbox/pipeline@0.4.4
  - @webblackbox/protocol@0.4.4
  - @webblackbox/recorder@0.4.4

## 0.4.3

### Changed

- No browser SDK source or runtime changes shipped in this release. The version bump keeps the package aligned with the extension-focused 0.4.3 workspace release.

## 0.4.2

### Changed

- No browser SDK source or runtime changes shipped in this release. The version bump keeps the package aligned with the 0.4.2 workspace release.

## 0.4.1

### Changed

- No browser SDK source or runtime changes shipped in this release. The version bump keeps the package aligned with the 0.4.1 workspace release.

## 0.4.0

### Changed

- Lite SDK exports that materialize DOM snapshots as HTML blobs now round-trip correctly through the archive pipeline and player stack.
- Picked up the pipeline/protocol/recorder 0.4.0 updates for integrity-checked archive handling and consistent request-id normalization across downstream tooling.

## 0.3.0

### Changed

- No browser SDK source or runtime changes shipped in this release. The version bump keeps the package aligned with the extension-focused 0.3.0 workspace release.

## 0.2.0

### Changed

- No browser SDK runtime changes in this release. The version bump keeps the package aligned with the 0.2.0 workspace release.

## 0.1.3

### Changed

- No browser SDK runtime changes in this release. The version bump keeps the package aligned with the 0.1.3 workspace release.

## 0.1.2

### Changed

- Refreshed the package README and public package docs for the renamed `webblackbox` browser SDK.

## 0.1.1

### Changed

- No browser SDK source changes in this release. The version bump kept the package aligned with the post-0.1.0 workspace release.

## 0.1.0

### Added

- Initial browser-side lite capture SDK release with event capture, DOM/materializer helpers, and injected page hooks.
- Published the package under the `webblackbox` name after the workspace directory rename from `packages/web-sdk`.
