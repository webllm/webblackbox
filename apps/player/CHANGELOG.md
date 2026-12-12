# @webblackbox/player

## 0.8.1

### Patch Changes

- 90a8238: Show the pre-encryption scan result in the sharing dialog and prevent uploads of blocked or unverified archives before sending any bytes.

## 0.8.0

### Minor Changes

- 5783fed: Classify HTTP errors and transport failures consistently in the Player, Markdown reports and MCP network diagnostics.

  Open archives at the highest-priority recorded failure and inspect the linked action, request and response, including recordings without visual media.

  Try a built-in save failure example from the hosted Player. File, demo and shared archive imports use the same playback and event navigation.

### Patch Changes

- 2d8045b: Show recorded CDP redirect hops with their initiating action and final request outcome. Distinguish requests from different tabs and frames that reuse a protocol request ID.
- 65085ca: Bring the selected raw event into view on narrow screens and support returning to the same evidence node by touch or keyboard.
- 482a457: - Enforce tab, frame, keyboard and network capture policies in the extension and recorder. Encrypted exports protect page titles, and the Player checks encryption before sending an upload.
  - Recover stopped and interrupted recordings from encrypted local storage, apply their retention deadlines, and keep the source when a download is canceled. Existing recordings and annotations migrate on upgrade.
  - Preserve events across failed chunk writes, track shared blob ownership atomically, and resolve time-range queries for new and older archives containing out-of-order events.
  - Expose the pipeline storage API through `@webblackbox/pipeline/storage`. Chrome release builds now produce separate store-safe and developer packages with a managed policy schema.
  - Delete expired shares at the end of their retention period and persist denied-access audits before sending the response.
- 5fd5823: Verify the deployed Player HTML, JavaScript, stylesheet, and built-in example against the local Pages build before reporting success.
- Updated dependencies [2d8045b]
- Updated dependencies [5783fed]
- Updated dependencies [482a457]
  - @webblackbox/player-sdk@0.8.0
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
  - @webblackbox/player-sdk@0.7.0

## 0.6.0

### Minor Changes

- Added screen-recording playback in the main stage, including WebM/MP4 blob loading, recording timeline markers, metadata, and synchronized seeking.
- Unified recording playback with the existing log playback progress bar so screenshots, recordings, actions, network, and errors share one timeline control.
- Updated Player CSP and localized UI strings for browser-safe video playback from archive blobs.

### Patch Changes

- Updated dependencies
  - @webblackbox/player-sdk@0.6.0
  - @webblackbox/protocol@0.6.0

## 0.5.0

### Minor Changes

- Rolled up the post-0.4.5 replay and sharing hardening work: replay views now stay within the Player CSP, block external replay resources, render runtime progress markers correctly, and flag metadata-only archives more clearly.
- Improved privacy-focused sharing output by using redacted client summaries and consistent error-count handling in replay diagnostics.

### Patch Changes

- Updated dependencies
  - @webblackbox/player-sdk@0.5.0
  - @webblackbox/protocol@0.5.0

## 0.4.5

### Patch Changes

- Added share privacy preflight UI that requires review of redaction coverage, detected sensitive signals, and preview samples before upload.
- Added replay confidence diagnostics to action cards so actions show joined trigger, request, error, and screenshot evidence.
- Reused computed replay diagnostic inputs during rendering to keep large-archive action views responsive.
- Updated dependencies
  - @webblackbox/player-sdk@0.4.5
  - @webblackbox/protocol@0.4.5

## 0.4.4

### Patch Changes

- Fixed playback timelines for archives that mix monotonic-time domains, so Play no longer stretches the session range and screenshot/network/action markers stay aligned with the loaded log.
- Restored visible, clickable progress markers and playhead rendering for screenshots, network requests, errors, and actions.
- Kept Playwright preview range filtering in the Player's normalized playback-time domain so partial-range scripts do not drop events from mixed-time archives.
- Updated dependencies
  - @webblackbox/player-sdk@0.4.4
  - @webblackbox/protocol@0.4.4

## 0.4.3

### Changed

- No package-specific UI or runtime changes shipped in this release. The version bump keeps the hosted Player aligned with the extension-focused 0.4.3 workspace release.

## 0.4.2

### Changed

- No package-specific UI or runtime changes shipped in this release. The version bump keeps the hosted Player aligned with the 0.4.2 workspace release.

## 0.4.1

### Changed

- Added English and Simplified Chinese localization across the hosted Player UI, including a toolbar language switcher that persists the selected locale.
- Localized compare summaries, network labels, screenshot descriptions, response preview copy, and share/load dialogs so generated analysis output follows the active language.
- Minified the Player build output to keep CI artifacts and hosted bundles smaller.

## 0.4.0

### Changed

- Normalized request-id extraction for scope inference, so main/iframe request scoping stays correct when events carry `requestId` in payload data instead of `ref.req`.
- Picked up `@webblackbox/player-sdk` 0.4.0 improvements, including integrity-checked archive opens and lite DOM diff support for HTML snapshot blobs.

## 0.3.0

### Changed

- Refreshed the hosted Player logo assets to match the updated WebBlackbox branding. No Player UI or runtime behavior changed in this release.

## 0.2.0

### Changed

- No package-specific UI or runtime changes in this release. The version bump keeps the hosted player aligned with the 0.2.0 workspace release.

## 0.1.3

### Changed

- Fixed GitHub Pages deployment authentication so release automation can push the `gh-pages` branch reliably from CI.

## 0.1.2

### Changed

- Made the empty playback stage clickable and keyboard-focusable as a shortcut to the archive file picker.

## 0.1.1

### Changed

- No package-specific source changes in this release. The version bump kept the Player aligned with the post-0.1.0 workspace release.

## 0.1.0

### Added

- Initial WebBlackbox archive player release with timeline, screenshots, network waterfall, console/error inspection, and archive comparison views.
- Included hosted-player deployment support, share flow integration, and player branding assets for the web UI.
