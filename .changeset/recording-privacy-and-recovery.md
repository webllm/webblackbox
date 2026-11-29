---
"@webblackbox/protocol": patch
"@webblackbox/recorder": patch
"webblackbox": patch
"@webblackbox/pipeline": minor
"@webblackbox/player-sdk": patch
"@webblackbox/extension": patch
"@webblackbox/player": patch
"@webblackbox/share-server": patch
---

- Enforce tab, frame, keyboard and network capture policies in the extension and recorder. Encrypted exports protect page titles, and the Player checks encryption before sending an upload.
- Recover stopped and interrupted recordings from encrypted local storage, apply their retention deadlines, and keep the source when a download is canceled. Existing recordings and annotations migrate on upgrade.
- Preserve events across failed chunk writes, track shared blob ownership atomically, and resolve time-range queries for new and older archives containing out-of-order events.
- Expose the pipeline storage API through `@webblackbox/pipeline/storage`. Chrome release builds now produce separate store-safe and developer packages with a managed policy schema.
- Delete expired shares at the end of their retention period and persist denied-access audits before sending the response.
