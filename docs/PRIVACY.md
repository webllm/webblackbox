# WebBlackbox Privacy Model

WebBlackbox is a browser debugging recorder. The commercial privacy baseline is local-first, minimal capture, explicit export, and encrypted sharing.

## Default Collection

By default, WebBlackbox records metadata needed to debug a session:

- user action metadata, not raw typed values
- network method, status, type, timing, and sanitized URL shape
- console metadata, not raw free-form payloads
- storage counts, not values or key names
- privacy provenance and scanner results

By default, WebBlackbox does not collect raw input values, DOM text, screenshots, storage values, cookies, raw headers, request bodies, or response bodies.

## Local Storage

The extension encrypts recorded events, blobs, indexes and session details (including titles and notes) in IndexedDB using a non-extractable AES-GCM key stored in the Chrome profile. Existing recordings migrate when the updated extension opens the store. The session list restores stopped and interrupted recordings after restart. The effective local retention period starts when recording stops, or at the last recorded event for an interrupted session. Enterprise policy can shorten this period.

## Export And Share

Entering an export passphrase encrypts the archive. Leaving the passphrase blank in the extension produces a plaintext file for local use. The extension keeps the source recording until Chrome confirms that the download completed.

The Player checks encryption and privacy findings before uploading. Public sharing requires an encrypted archive with a passing privacy preflight. An encrypted export stores its page title in a private entry and includes it in the privacy scan. Older encrypted archives with a title in the public manifest need a fresh export before sharing. The share server receives encrypted archive bytes and redacted public metadata. The archive passphrase stays with the user.

Public share links expire, can be revoked, and generate redacted audit events. Audit records do not include captured payloads, passphrases, API keys, raw URLs, raw selectors, or archive plaintext.

## Deletion

Deleting a local session removes local indexes, chunks, blobs, annotations, and object URLs. Revoking a share blocks future access. Expired share records and archive bytes are pruned according to the configured retention window.

## Telemetry And Logs

Operational logs and audit logs must not contain captured payloads, raw URLs, raw selectors, consent PII, passphrases, derived keys, archive plaintext, URL fragments, or selector hash keys.
