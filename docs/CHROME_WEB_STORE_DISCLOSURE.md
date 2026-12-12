# Chrome Web Store Disclosure Source

## Single Purpose

WebBlackbox records browser debugging metadata for sessions that the user explicitly starts, then lets the user export an encrypted `.webblackbox` archive for local debugging or support.

## Permission Rationale

- `activeTab` grants temporary access to the active tab after a user gesture.
- `scripting` injects capture code after recording starts.
- `storage` stores local settings and redacted audit records and reads managed policies.
- `offscreen` runs the local recording pipeline in an extension document.
- `tabCapture` supplies the selected tab's media stream for the optional screen-recording feature.
- `alarms` wakes the extension to delete recordings at their retention deadline.
- `downloads` saves user-requested archive exports and reports when the download finishes.

The store-safe profile does not request `debugger`, persistent `<all_urls>` host permissions, or always-on all-sites content scripts.

## Privacy Practices

After activation, the store build observes page fetch and XMLHttpRequest metadata such as sanitized URLs, methods, status codes, and timing.

Full mode also records page errors. Users can select DOM-rendered screenshots, a tab recording, both, or neither. These images and videos may contain visible personal information. DOM screenshots can omit embedded or protected media. The store build has no access to Chrome DevTools Protocol diagnostics or response bodies.

Default capture masks or disables raw input values, DOM text, screenshots, storage values, cookies, raw headers, request bodies, and response bodies. Exports include a privacy manifest and scanner result.

The extension encrypts recorded data in the Chrome profile. Users can enter a passphrase to encrypt a local export or leave it blank for a local plaintext copy. Public shares require an encrypted archive and a passing privacy scan. Archive passphrases stay with the user.

## Limited Use Statement

WebBlackbox uses captured data only to provide user-requested debugging, playback, export, and share functionality. Captured data is not sold, used for advertising, or used for unrelated profiling.
