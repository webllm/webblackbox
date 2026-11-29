<p align="center">
  <a href="https://github.com/webllm/webblackbox"><img src="https://raw.githubusercontent.com/webllm/webblackbox/main/logo.png" alt="WebBlackbox" width="80" /></a>
</p>

<h1 align="center">@webblackbox/pipeline</h1>

<p align="center">
  Chunking, indexing, blob storage, and encrypted archive export pipeline.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@webblackbox/pipeline"><img src="https://img.shields.io/npm/v/@webblackbox/pipeline.svg?color=f97316" alt="npm version" /></a>
  <a href="https://github.com/webllm/webblackbox/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@webblackbox/pipeline?color=374151" alt="License" /></a>
  <a href="https://github.com/webllm/webblackbox"><img src="https://img.shields.io/badge/Part%20of-WebBlackbox-000?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiI+PHJlY3Qgd2lkdGg9IjE2IiBoZWlnaHQ9IjE2IiByeD0iMyIgZmlsbD0iIzFhMWEyZSIvPjxwYXRoIGQ9Ik0zIDhoMi41bDIuNS00TDEwLjUgMTIgMTMgOCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZjk3MzE2IiBzdHJva2Utd2lkdGg9IjEuNSIvPjwvc3ZnPg==" alt="WebBlackbox" /></a>
</p>

---

The event processing pipeline for WebBlackbox. Handles chunking, indexing, blob storage, and archive export for recorded sessions.

## Overview

- **FlightRecorderPipeline** — Main pipeline orchestrating the full event processing lifecycle
- **EventChunker** — Groups events into size-bounded chunks with codec support
- **EventIndexer** — Builds time-based, request-based, and inverted text search indexes on demand from stored chunks
- **Codec** — NDJSON chunk codec support for `none`, `gzip`, `br`, and `zst`
- **Archive Export** — Creates `.webblackbox` ZIP archives with optional AES-GCM encryption
- **PipelineStorage** — Abstract storage interface with in-memory implementation
- **Encrypted IndexedDB** — `IndexedDbPipelineStorage.openEncrypted(databaseName)` opens a profile-local store with a non-extractable key and migrates existing recording data. Storage-only clients can import from `@webblackbox/pipeline/storage`.
- **IndexedDB Quota Recovery** — Indexed storage evicts oldest sessions on quota pressure (best-effort)

## Usage

### Basic Pipeline

```typescript
import { FlightRecorderPipeline, MemoryPipelineStorage } from "@webblackbox/pipeline";
import type { SessionMetadata } from "@webblackbox/protocol";

const session: SessionMetadata = {
  sid: "S-1706000000000-abc",
  tabId: 123,
  startedAt: Date.now(),
  mode: "lite",
  url: "https://example.com",
  tags: ["debug"]
};

const pipeline = new FlightRecorderPipeline({
  session,
  storage: new MemoryPipelineStorage(),
  maxChunkBytes: 512 * 1024, // 512KB per chunk
  chunkCodec: "gzip" // supported codecs: none | gzip | br | zst
});

// Start the pipeline
await pipeline.start();

// Ingest events
for (const event of events) {
  await pipeline.ingest(event);
}

// Flush remaining events
await pipeline.flush();

// Build search indexes on demand from persisted chunks
const indexes = await pipeline.finalizeIndexes();

// Export as archive
const result = await pipeline.exportBundle({
  passphrase: "optional-encryption-key",
  includeScreenshots: true,
  maxArchiveBytes: 100 * 1024 * 1024,
  recentWindowMs: 20 * 60 * 1000
});

console.log(`Exported: ${result.fileName} (${result.bytes.length} bytes)`);
```

`includeScreenshots`, `maxArchiveBytes`, and `recentWindowMs` are optional export filters. If omitted, export includes the full retained session.

### Optional At-Rest Storage Encryption

`EncryptedPipelineStorage` encrypts chunk/blob cache payload bytes before persistence (for example when using IndexedDB storage).

```typescript
import {
  EncryptedPipelineStorage,
  IndexedDbPipelineStorage,
  derivePipelineStorageKey
} from "@webblackbox/pipeline";

const derived = await derivePipelineStorageKey("cache-passphrase");

const storage = new EncryptedPipelineStorage(
  new IndexedDbPipelineStorage("webblackbox-flight-recorder"),
  {
    key: derived.key
  }
);

// Persist derived.salt + derived.iterations with your own secure key policy.
```

Note: this protects event/blob payload bytes at rest; indexes and session metadata remain plaintext for queryability.

### Blob Storage

```typescript
// Store binary data (screenshots, DOM snapshots, response bodies)
const hash = await pipeline.putBlob("image/webp", screenshotBytes);
// Returns SHA-256 hash for content-addressable retrieval
```

## Event Chunking

The `EventChunker` groups events into size-bounded chunks:

```typescript
import { EventChunker } from "@webblackbox/pipeline";

const chunker = new EventChunker(
  512 * 1024, // Max 512KB per chunk
  "gzip" // Codec: none | gzip | br | zst
);

// Append events; returns a finalized chunk when size threshold is reached
const chunk = await chunker.append(event);
if (chunk) {
  // chunk.meta: ChunkTimeIndexEntry (timestamps, size, hash)
  // chunk.bytes: Uint8Array (encoded NDJSON)
  // chunk.events: WebBlackboxEvent[] (original events)
}

// Flush remaining events
const remaining = await chunker.flush();
```

### FinalizedChunk

```typescript
type FinalizedChunk = {
  meta: ChunkTimeIndexEntry; // Chunk metadata for indexing
  bytes: Uint8Array; // Encoded event data
  events: WebBlackboxEvent[]; // Original events in this chunk
};
```

## Indexing

`FlightRecorderPipeline` does not retain full request/text indexes in memory while recording. It rebuilds them from persisted chunks when `finalizeIndexes()` or `exportBundle()` runs, which keeps long-running extension sessions memory-bounded.

The `EventIndexer` builds three types of indexes:

```typescript
import { EventIndexer } from "@webblackbox/pipeline";

const indexer = new EventIndexer();

// Add chunk metadata for time-based indexing
indexer.addChunk(chunkMeta);

// Add events for request and text indexing
indexer.addEvents(events);

// Get all indexes
const { time, request, inverted } = indexer.snapshot();
```

### Index Types

| Index              | Purpose                      | Structure                                                                                   |
| ------------------ | ---------------------------- | ------------------------------------------------------------------------------------------- |
| **Time Index**     | Locate chunks by timestamp   | `{ chunkId, seq, tStart, tEnd, monoStart, monoEnd, eventCount, byteLength, codec, sha256 }` |
| **Request Index**  | Map request IDs to event IDs | `{ reqId, eventIds[] }`                                                                     |
| **Inverted Index** | Full-text search             | `{ term, eventIds[] }`                                                                      |

## Codec

```typescript
import { encodeEventsNdjson, decodeEventsNdjson } from "@webblackbox/pipeline";

// Encode events as NDJSON
const bytes = encodeEventsNdjson(events);

// Decode NDJSON back to events
const decoded = decodeEventsNdjson(bytes);
```

## SHA-256 Hashing

```typescript
import { sha256Hex } from "@webblackbox/pipeline";

const hash = await sha256Hex(data); // Returns hex string
```

## Storage Interface

```typescript
import type { PipelineStorage } from "@webblackbox/pipeline";

// Implement custom storage backend
class CustomStorage implements PipelineStorage {
  async putSession(metadata: SessionMetadata): Promise<void> {
    /* ... */
  }
  async getSession(sid: string): Promise<SessionMetadata | undefined> {
    /* ... */
  }
  async putChunk(chunk: StoredChunk): Promise<void> {
    /* ... */
  }
  async listChunks(sid: string): Promise<StoredChunk[]> {
    /* ... */
  }
  async getChunk(sid: string, chunkId: string): Promise<StoredChunk | undefined> {
    /* ... */
  }
  async putBlob(blob: StoredBlob, sidHint?: string): Promise<void> {
    /* ... */
  }
  async getBlob(hash: string): Promise<StoredBlob | undefined> {
    /* ... */
  }
  async listBlobs(): Promise<StoredBlob[]> {
    /* ... */
  }
  async putIndexes(sid: string, indexes: object): Promise<void> {
    /* ... */
  }
  async getIndexes(sid: string): Promise<object> {
    /* ... */
  }
  async putIntegrity(sid: string, manifest: HashesManifest): Promise<void> {
    /* ... */
  }
  async getIntegrity(sid: string): Promise<HashesManifest | undefined> {
    /* ... */
  }
}
```

### MemoryPipelineStorage

In-memory implementation using Maps. Features:

- Blob deduplication by SHA-256 hash
- Reference counting for shared blobs
- Suitable for extension offscreen documents and testing

## Archive Format

### Structure

```
session.webblackbox (ZIP)
├── manifest.json           # Export metadata
├── privacy/
│   ├── manifest.json       # Effective policy and scan result, when present
│   └── site.json           # Private page title in encrypted exports, when present
├── events/
│   ├── C-000001.ndjson     # Event chunks (NDJSON)
│   └── ...
├── index/
│   ├── time.json           # Time-based chunk index
│   ├── req.json            # Request ID mapping
│   └── inv.json            # Full-text search index
├── blobs/
│   ├── sha256-<hash>.webp  # Binary blobs (screenshots, etc.)
│   └── ...
└── integrity/
    └── hashes.json         # SHA-256 hashes (encrypted in encrypted archives)
```

### Encryption

```typescript
const result = await pipeline.exportBundle({
  passphrase: "my-secret-key"
});
```

When a passphrase is provided:

- **KDF**: PBKDF2 with SHA-256, 120,000 iterations, random salt
- **Encryption**: AES-GCM with per-file random IVs
- Encryption covers event chunks, indexes, blobs, privacy entries, and the integrity hash list. The public site entry contains the sanitized origin. Readers recover the title after decryption.
- **Manifest**: Remains unencrypted (contains encryption metadata); its hash is covered by the encrypted hash list
- **Integrity**: SHA-256 hashes computed on encrypted content
- **Readers**: refuse an encrypted archive whose hash list or any session-content entry is missing from the encryption map, so archives written before the hash list was encrypted cannot be opened

### Decompression Limits

Readers (`readWebBlackboxArchive`, `WebBlackboxPlayer.open`) refuse archives that decompress past 64 MiB for any single entry or decoded event chunk, or 1 GiB in total, and stop inflating as soon as an entry outgrows the size it declares. Pass `limits: { maxEntryBytes, maxTotalBytes }` to change the budget. `createWebBlackboxArchive` checks the same limits (or its own `limits` option) and fails instead of writing an archive readers would refuse, and `maxArchiveBytes` is capped at the 1 GiB total.

### Archive Creation

```typescript
import { createWebBlackboxArchive } from "@webblackbox/pipeline";

const { bytes, integrity } = await createWebBlackboxArchive(
  {
    manifest,
    chunks, // StoredChunk[]
    timeIndex, // ChunkTimeIndexEntry[]
    requestIndex, // RequestIndexEntry[]
    invertedIndex, // InvertedIndexEntry[]
    blobs // StoredBlob[]
  },
  {
    passphrase: "optional"
  }
);
```

## License

[MIT](https://github.com/webllm/webblackbox/blob/main/LICENSE)
