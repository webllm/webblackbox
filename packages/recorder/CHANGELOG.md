# @webblackbox/recorder

## 0.7.2

### Patch Changes

- fa72518: Limit metadata-only console and exception events to typed fields and sanitized source locations. Omit remote object previews, exception descriptions and raw stack traces.
- c922f2b: Mask sensitive nodes before rendering Lite screenshots and reject unverified images when masking is required.

## 0.7.1

### Patch Changes

- 367f24d: Preserve explicit fetch and XHR cancellations in Lite archives so that the Player opens at an actionable failure first.
- 482a457: - Enforce tab, frame, keyboard and network capture policies in the extension and recorder. Encrypted exports protect page titles, and the Player checks encryption before sending an upload.
  - Recover stopped and interrupted recordings from encrypted local storage, apply their retention deadlines, and keep the source when a download is canceled. Existing recordings and annotations migrate on upgrade.
  - Preserve events across failed chunk writes, track shared blob ownership atomically, and resolve time-range queries for new and older archives containing out-of-order events.
  - Expose the pipeline storage API through `@webblackbox/pipeline/storage`. Chrome release builds now produce separate store-safe and developer packages with a managed policy schema.
  - Delete expired shares at the end of their retention period and persist denied-access audits before sending the response.
- Updated dependencies [482a457]
  - @webblackbox/protocol@0.7.1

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

## 0.6.0

### Minor Changes

- Normalized `screen.recording.*` raw events into protocol events.
- Classified screen recordings as high-sensitivity capture data and enforced the `screenRecordings` capture-policy gate.

### Patch Changes

- Updated dependencies
  - @webblackbox/protocol@0.6.0

## 0.5.0

### Minor Changes

- Rolled up the post-0.4.5 capture-policy work: recorder events now carry privacy classification metadata and capture adapters receive policy context before emitting sensitive categories.
- Sanitized URLs and target selectors earlier in the recorder path and added coverage for capture-policy gates.

### Patch Changes

- Updated dependencies
  - @webblackbox/protocol@0.5.0

## 0.4.5

### Patch Changes

- No recorder runtime changes shipped in this release. The version bump keeps the package aligned with the broader 0.4.5 capture performance and redaction-default updates.
- Updated dependencies
  - @webblackbox/protocol@0.4.5

## 0.4.4

### Patch Changes

- No recorder runtime changes shipped in this release. The version bump keeps the recorder package aligned with the Player timeline and marker fixes in the 0.4.4 workspace release.
- Updated dependencies
  - @webblackbox/protocol@0.4.4

## 0.4.3

### Changed

- No package-specific runtime changes shipped in this release. The version bump keeps the recorder package aligned with the extension-focused 0.4.3 workspace release.

## 0.4.2

### Changed

- No package-specific runtime changes shipped in this release. The version bump keeps the recorder package aligned with the 0.4.2 workspace release.

## 0.4.1

### Changed

- No package-specific runtime changes shipped in this release. The version bump keeps the recorder package aligned with the 0.4.1 workspace release.

## 0.4.0

### Changed

- Normalized request-id extraction through the shared protocol helpers so action-span tracking and content-event normalization accept `reqId`, `requestId`, and nested `request.requestId` consistently.
- Backfilled `ref.req` on action-linked events when request ids are only present in payload data, keeping downstream request/action association stable.

## 0.3.0

### Changed

- No package-specific runtime changes shipped in this release. The version bump keeps the recorder package aligned with the extension-focused 0.3.0 workspace release.

## 0.2.0

### Changed

- No package-specific runtime changes in this release. The version bump keeps the recorder package aligned with the 0.2.0 workspace release.

## 0.1.3

### Changed

- No package-specific runtime changes in this release. The version bump keeps the recorder package aligned with the 0.1.3 workspace release.

## 0.1.2

### Changed

- Refreshed the package README to better document recorder configuration, freeze policy, and export responsibilities.

## 0.1.1

### Changed

- No package-specific source changes in this release. The version bump kept the recorder package aligned with the post-0.1.0 workspace release.

## 0.1.0

### Added

- Initial recorder package with ring-buffer capture management, freeze-policy evaluation, redaction helpers, and export orchestration.
