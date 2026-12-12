# @webblackbox/extension

## 0.7.2

### Patch Changes

- 2486b6a: Keep short-lived iframe and worker debugger setup off the recording queue so a missing child response cannot block capture, stop or export. Cancel further setup when a target disappears.
- fa72518: Limit metadata-only console and exception events to typed fields and sanitized source locations. Omit remote object previews, exception descriptions and raw stack traces.
- af5491a: Capture page diagnostics and optional DOM screenshots in store Full sessions, show the supported coverage, and report startup failures when page access or a required debugger is unavailable.
- c922f2b: Mask sensitive nodes before rendering Lite screenshots and reject unverified images when masking is required.
- 2f0fb9a: Reconnect the existing offscreen pipeline when Chrome wakes an idle service worker so stopped sessions export on the first attempt.
- d522e07: Keep video outside the selected time range out of archives. If a window splits a WebM recording, choose a wider window or exclude the video before downloading.
- 93bb976: Reject exports that cannot fit any events, report the range of size-limited archives and keep the original session available for retry.
- 681bac8: Flush navigation clicks and submissions before a page unloads. Drain queued page requests, console messages, and exceptions on stop while excluding later input from the recording.
- 4ca8611: Anchor delayed and repeated exports to the recorded stop time, including sessions stopped in a different browser context.
- 385b350: Record page fetch and XMLHttpRequest metadata in store Lite sessions without broadening Chrome permissions or duplicating browser network events in development builds.
- Updated dependencies [2486b6a]
- Updated dependencies [fa72518]
- Updated dependencies [af5491a]
- Updated dependencies [c922f2b]
- Updated dependencies [d522e07]
- Updated dependencies [93bb976]
- Updated dependencies [dd79ddf]
- Updated dependencies [681bac8]
- Updated dependencies [4ca8611]
  - @webblackbox/cdp-router@0.7.2
  - @webblackbox/recorder@0.7.2
  - webblackbox@0.7.2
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
- Updated dependencies [2281247]
  - webblackbox@0.7.1
  - @webblackbox/recorder@0.7.1
  - @webblackbox/protocol@0.7.1
  - @webblackbox/pipeline@0.8.0
  - @webblackbox/cdp-router@0.7.1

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
  - @webblackbox/cdp-router@0.7.0
  - webblackbox@0.7.0

## 0.6.0

### Minor Changes

- Added Lite-mode reload confirmation so users can choose whether to reload the current page before capture starts.
- Added Full visual capture modes for screenshots, tab recording, both, or none, with popup state persistence and export policy derived from the selected visual mode.
- Added full-mode tab screen recording capture, kept tab-scoped recordings active across same-tab navigations, and enforced enterprise site policy after navigation.
- Improved popup session recovery on reopen so active start/stop state is refreshed even if the initial service-worker push was missed.

### Patch Changes

- Updated dependencies
  - @webblackbox/cdp-router@0.6.0
  - @webblackbox/pipeline@0.6.0
  - @webblackbox/protocol@0.6.0
  - @webblackbox/recorder@0.6.0
  - webblackbox@0.6.0

## 0.5.0

### Minor Changes

- Rolled up the post-0.4.5 privacy and export hardening work: store-safe capture defaults, enterprise capture-policy caps, origin-scoped recording, local export audit events, and full-mode capture policy application now work together across lite and full modes.
- Reworked local export UX and reliability with service-worker keepalive, runtime export acknowledgements, stalled-export feedback, privacy-finding alerts, optional passphrase downloads, and a popup toggle for sensitive-info alerting.

### Patch Changes

- Updated dependencies
  - @webblackbox/cdp-router@0.5.0
  - @webblackbox/pipeline@0.5.0
  - @webblackbox/protocol@0.5.0
  - @webblackbox/recorder@0.5.0
  - webblackbox@0.5.0

## 0.4.10

### Patch Changes

- Added a popup export option for sensitive-info alerts. The alert remains enabled by default, and disabling it suppresses popup privacy warning alerts for local exports.

## 0.4.9

### Patch Changes

- Made export passphrases optional for local downloads: leaving the passphrase prompt empty now downloads an unencrypted archive, while entering a passphrase still produces an AES-GCM encrypted archive.
- Updated dependencies
  - @webblackbox/pipeline@0.4.6

## 0.4.8

### Patch Changes

- Changed local exports to download even when the privacy scanner finds possible sensitive data, and surfaced those findings as a popup warning instead of a blocking export failure.

## 0.4.7

### Patch Changes

- Handled passphrase export button clicks directly so Chrome popup form submission quirks cannot leave the export dialog inert.

## 0.4.6

### Patch Changes

- Forced Chrome install/update detection onto a new extension package version after the popup export reliability fixes.

## 0.4.5

### Patch Changes

- Lazy-loaded the content capture agent and connected the content port only while recording, cutting idle page overhead when the extension is installed but inactive.
- Installed lite `webRequest` capture only for active lite sessions and gated injected hooks by recording state so page hooks stop emitting outside capture windows.
- Hardened full-mode CDP cleanup with attach-failure teardown, artifact capture timeouts, bounded request metadata retention, and CPU profiler shutdown safeguards.
- Expanded real-world product gates for lite/full capture, memory pressure, archive evidence, and headless runtime control paths.
- Updated dependencies
  - @webblackbox/cdp-router@0.4.5
  - @webblackbox/pipeline@0.4.5
  - @webblackbox/protocol@0.4.5
  - @webblackbox/recorder@0.4.5
  - webblackbox@0.4.5

## 0.4.4

### Patch Changes

- No extension runtime changes shipped in this release. The version bump keeps the extension aligned with the Player timeline and marker fixes in the 0.4.4 workspace release.
- Updated dependencies
  - @webblackbox/cdp-router@0.4.4
  - @webblackbox/pipeline@0.4.4
  - @webblackbox/protocol@0.4.4
  - @webblackbox/recorder@0.4.4
  - webblackbox@0.4.4

## 0.4.3

### Changed

- Hardened the full-chain end-to-end demo harness so Chrome startup retries with fresh profiles and ports, emits log-tail diagnostics when the DevTools endpoint never comes up, and tears down child browser processes more reliably.
- Removed the unused `cookies` and `activeTab` permissions from the generated extension manifest, and added regression coverage so release artifacts stay aligned with the extension's actual permission usage.

## 0.4.2

### Changed

- Removed the unused `alarms` permission from the packaged extension manifest, tightening the extension's declared permission surface.
- Dropped the matching `chrome.alarms` API typing and README permission note so the codebase and extension docs stay aligned with what the extension actually uses.

## 0.4.1

### Changed

- Added English and Simplified Chinese localization across the popup, options, sessions, content, and offscreen surfaces, including locale-aware page titles, status text, and marker labels.
- Localized the Chrome manifest through `_locales` message catalogs and tightened build validation so packaged release artifacts include the required locale assets.

## 0.4.0

### Changed

- Normalized performance-budget network failure sampling so full-mode `network.response` events with nested response payloads no longer inflate error-rate breaches.
- Simplified the release packaging pipeline into a single Node-based build flow, with manifest validation and updated packaging coverage for the generated Chrome artifact.

## 0.3.0

### Changed

- Hardened popup, options, and sessions rendering by escaping dynamic content and moving the extension pages off string-built markup onto DOM API rendering, with new coverage for the shared HTML helpers and page UI flows.
- Reworked the build and release pipeline so the manifest is generated and validated from package metadata, Chrome Web Store ZIP packaging is pure Node.js, and `pnpm verify` now exercises lint, typecheck, tests, and packaging in one pass.
- Refreshed the packaged extension icons to match the updated WebBlackbox logo.

## 0.2.0

### Changed

- Disabled `Start Lite` and `Start Full` in the popup while the current tab is already recording.
- Added popup regression coverage so same-tab recording keeps start actions locked while other tabs can still start independently.

## 0.1.3

### Changed

- Synced `public/manifest.json`, `build/manifest.json`, and packaged Chrome zip naming to `apps/extension/package.json`.
- Added a manifest sync step so release artifacts stop drifting from the extension package version.

## 0.1.2

### Changed

- Added direct `Sessions` and `Options` navigation actions to the popup.
- Surfaced the extension version in the popup header and bootstrap error state.

## 0.1.1

### Changed

- Hardened the lite perf regression harness so CI waits more reliably for Chrome's DevTools endpoint before failing.
- Improved startup-flake diagnostics by retrying Chrome launches and surfacing more actionable failure context.

## 0.1.0

### Added

- Initial Chrome extension release with lite and full recording modes, popup/options/sessions pages, local export, and Player handoff.
- Included offscreen pipeline storage, CDP-backed full-mode capture, and browser-side lite capture for in-browser recording.
