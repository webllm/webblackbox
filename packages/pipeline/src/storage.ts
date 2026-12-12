import type {
  ChunkTimeIndexEntry,
  HashesManifest,
  InvertedIndexEntry,
  RequestIndexEntry,
  SessionMetadata
} from "@webblackbox/protocol";

import { decodeEventsNdjson } from "./codec.js";

export type StoredChunk = {
  sid: string;
  meta: ChunkTimeIndexEntry;
  bytes: Uint8Array;
};

export type StoredBlob = {
  hash: string;
  mime: string;
  size: number;
  bytes: Uint8Array;
  createdAt: number;
  refCount: number;
};

export type StoredIndexes = {
  time: ChunkTimeIndexEntry[];
  request: RequestIndexEntry[];
  inverted: InvertedIndexEntry[];
};

export type PipelineStorage = {
  putSession(metadata: SessionMetadata): Promise<void>;
  getSession(sid: string): Promise<SessionMetadata | undefined>;
  /** Upsert by session and chunk ID. A failed acknowledgement can cause a retry. */
  putChunk(chunk: StoredChunk): Promise<void>;
  listChunks(sid: string): Promise<StoredChunk[]>;
  getLatestChunkMeta(sid: string): Promise<ChunkTimeIndexEntry | undefined>;
  getChunk(sid: string, chunkId: string): Promise<StoredChunk | undefined>;
  putBlob(blob: StoredBlob, sidHint?: string): Promise<void>;
  getBlob(hash: string): Promise<StoredBlob | undefined>;
  listBlobs(): Promise<StoredBlob[]>;
  putIndexes(sid: string, indexes: StoredIndexes): Promise<void>;
  getIndexes(sid: string): Promise<StoredIndexes>;
  putIntegrity(sid: string, manifest: HashesManifest): Promise<void>;
  getIntegrity(sid: string): Promise<HashesManifest | undefined>;
  deleteSession(sid: string, blobHashes?: string[]): Promise<void>;
};

const EMPTY_INDEXES: StoredIndexes = {
  time: [],
  request: [],
  inverted: []
};
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const MAX_QUOTA_RECOVERY_ATTEMPTS = 2;
const STORAGE_ENCRYPTION_MAGIC = new Uint8Array([0x57, 0x42, 0x45, 0x31]); // WBE1
const STORAGE_ENCRYPTION_IV_BYTES = 12;
const STORAGE_ENCRYPTION_KDF_ITERATIONS = 120_000;

export type PipelineStorageKeyOptions = {
  salt?: Uint8Array;
  iterations?: number;
};

export type DerivedPipelineStorageKey = {
  key: CryptoKey;
  salt: Uint8Array;
  iterations: number;
};

export type EncryptedPipelineStorageOptions = {
  key: CryptoKey | Promise<CryptoKey>;
};

export class MemoryPipelineStorage implements PipelineStorage {
  private readonly sessions = new Map<string, SessionMetadata>();

  private readonly chunks = new Map<string, Map<string, StoredChunk>>();

  private readonly blobs = new Map<string, StoredBlob>();

  private readonly blobRefs = new Map<string, Set<string>>();

  private readonly indexes = new Map<string, StoredIndexes>();

  private readonly integrity = new Map<string, HashesManifest>();

  public async putSession(metadata: SessionMetadata): Promise<void> {
    this.sessions.set(metadata.sid, metadata);
  }

  public async getSession(sid: string): Promise<SessionMetadata | undefined> {
    return this.sessions.get(sid);
  }

  public async putChunk(chunk: StoredChunk): Promise<void> {
    const existing = this.chunks.get(chunk.sid) ?? new Map<string, StoredChunk>();
    existing.set(chunk.meta.chunkId, chunk);
    this.chunks.set(chunk.sid, existing);
  }

  public async listChunks(sid: string): Promise<StoredChunk[]> {
    const chunks = this.chunks.get(sid)?.values() ?? [];
    return [...chunks].sort((left, right) => left.meta.seq - right.meta.seq);
  }

  public async getLatestChunkMeta(sid: string): Promise<ChunkTimeIndexEntry | undefined> {
    const chunks = this.chunks.get(sid)?.values() ?? [];
    let latest: ChunkTimeIndexEntry | undefined;

    for (const chunk of chunks) {
      if (!latest || chunk.meta.seq > latest.seq) {
        latest = chunk.meta;
      }
    }

    return latest;
  }

  public async getChunk(sid: string, chunkId: string): Promise<StoredChunk | undefined> {
    return this.chunks.get(sid)?.get(chunkId);
  }

  public async putBlob(blob: StoredBlob, sidHint?: string): Promise<void> {
    const trackingSid = normalizeTrackingSid(sidHint);

    if (trackingSid && !this.trackBlobHashForSession(trackingSid, blob.hash)) {
      return;
    }

    const existing = this.blobs.get(blob.hash);

    if (existing) {
      this.blobs.set(blob.hash, {
        ...existing,
        refCount: existing.refCount + 1
      });
      return;
    }

    this.blobs.set(blob.hash, blob);
  }

  public async getBlob(hash: string): Promise<StoredBlob | undefined> {
    return this.blobs.get(hash);
  }

  public async listBlobs(): Promise<StoredBlob[]> {
    return [...this.blobs.values()];
  }

  public async putIndexes(sid: string, indexes: StoredIndexes): Promise<void> {
    this.indexes.set(sid, indexes);
  }

  public async getIndexes(sid: string): Promise<StoredIndexes> {
    return this.indexes.get(sid) ?? EMPTY_INDEXES;
  }

  public async putIntegrity(sid: string, manifest: HashesManifest): Promise<void> {
    this.integrity.set(sid, manifest);
  }

  public async getIntegrity(sid: string): Promise<HashesManifest | undefined> {
    return this.integrity.get(sid);
  }

  public async deleteSession(sid: string, blobHashes: string[] = []): Promise<void> {
    const trackedBlobHashes = this.getTrackedBlobHashes(sid);
    const mergedBlobHashes = mergeBlobHashes(blobHashes, trackedBlobHashes);

    this.sessions.delete(sid);
    this.chunks.delete(sid);
    this.blobRefs.delete(sid);
    this.indexes.delete(sid);
    this.integrity.delete(sid);

    for (const hash of mergedBlobHashes) {
      const blob = this.blobs.get(hash);

      if (!blob) {
        continue;
      }

      if (blob.refCount <= 1) {
        this.blobs.delete(hash);
      } else {
        this.blobs.set(hash, {
          ...blob,
          refCount: blob.refCount - 1
        });
      }
    }
  }

  private trackBlobHashForSession(sid: string, hash: string): boolean {
    if (!SHA256_HEX_PATTERN.test(hash)) {
      return true;
    }

    const existing = this.blobRefs.get(sid);

    if (existing?.has(hash)) {
      return false;
    }

    const next = existing ?? new Set<string>();
    next.add(hash);
    this.blobRefs.set(sid, next);
    return true;
  }

  private getTrackedBlobHashes(sid: string): string[] {
    return [...(this.blobRefs.get(sid) ?? new Set<string>())];
  }
}

/**
 * Derives an AES-GCM key for at-rest pipeline storage encryption.
 * Persist the returned salt to derive the same key for future reads.
 */
export async function derivePipelineStorageKey(
  passphrase: string,
  options: PipelineStorageKeyOptions = {}
): Promise<DerivedPipelineStorageKey> {
  const iterations = normalizePositiveInt(options.iterations, STORAGE_ENCRYPTION_KDF_ITERATIONS);
  const salt = options.salt ? Uint8Array.from(options.salt) : randomBytes(16);
  const cryptoApi = requireCryptoApi();
  const baseKey = await cryptoApi.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  const key = await cryptoApi.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      iterations,
      salt: toArrayBuffer(salt)
    },
    baseKey,
    {
      name: "AES-GCM",
      length: 256
    },
    false,
    ["encrypt", "decrypt"]
  );

  return {
    key,
    salt,
    iterations
  };
}

/**
 * PipelineStorage wrapper that encrypts chunk/blob payload bytes before writing
 * and decrypts on read. Metadata/indexes remain plaintext for queryability.
 */
export class EncryptedPipelineStorage implements PipelineStorage {
  private readonly cipher: StorageCipher;

  public constructor(
    private readonly storage: PipelineStorage,
    options: EncryptedPipelineStorageOptions
  ) {
    this.cipher = new StorageCipher(Promise.resolve(options.key));
  }

  public async putSession(metadata: SessionMetadata): Promise<void> {
    await this.storage.putSession(metadata);
  }

  public async getSession(sid: string): Promise<SessionMetadata | undefined> {
    return this.storage.getSession(sid);
  }

  public async putChunk(chunk: StoredChunk): Promise<void> {
    await this.storage.putChunk({
      ...chunk,
      bytes: await this.cipher.encryptStoredBytes(chunk.bytes)
    });
  }

  public async listChunks(sid: string): Promise<StoredChunk[]> {
    const chunks = await this.storage.listChunks(sid);
    return Promise.all(
      chunks.map(async (chunk) => {
        return {
          ...chunk,
          bytes: await this.cipher.decryptStoredBytes(chunk.bytes)
        };
      })
    );
  }

  public async getLatestChunkMeta(sid: string): Promise<ChunkTimeIndexEntry | undefined> {
    return this.storage.getLatestChunkMeta(sid);
  }

  public async getChunk(sid: string, chunkId: string): Promise<StoredChunk | undefined> {
    const chunk = await this.storage.getChunk(sid, chunkId);

    if (!chunk) {
      return undefined;
    }

    return {
      ...chunk,
      bytes: await this.cipher.decryptStoredBytes(chunk.bytes)
    };
  }

  public async putBlob(blob: StoredBlob, sidHint?: string): Promise<void> {
    await this.storage.putBlob(
      {
        ...blob,
        bytes: await this.cipher.encryptStoredBytes(blob.bytes)
      },
      sidHint
    );
  }

  public async getBlob(hash: string): Promise<StoredBlob | undefined> {
    const blob = await this.storage.getBlob(hash);

    if (!blob) {
      return undefined;
    }

    return {
      ...blob,
      bytes: await this.cipher.decryptStoredBytes(blob.bytes)
    };
  }

  public async listBlobs(): Promise<StoredBlob[]> {
    const blobs = await this.storage.listBlobs();
    return Promise.all(
      blobs.map(async (blob) => {
        return {
          ...blob,
          bytes: await this.cipher.decryptStoredBytes(blob.bytes)
        };
      })
    );
  }

  public async putIndexes(sid: string, indexes: StoredIndexes): Promise<void> {
    await this.storage.putIndexes(sid, indexes);
  }

  public async getIndexes(sid: string): Promise<StoredIndexes> {
    return this.storage.getIndexes(sid);
  }

  public async putIntegrity(sid: string, manifest: HashesManifest): Promise<void> {
    await this.storage.putIntegrity(sid, manifest);
  }

  public async getIntegrity(sid: string): Promise<HashesManifest | undefined> {
    return this.storage.getIntegrity(sid);
  }

  public async deleteSession(sid: string, blobHashes?: string[]): Promise<void> {
    await this.storage.deleteSession(sid, blobHashes);
  }
}

class StorageCipher {
  public constructor(private readonly keyPromise: Promise<CryptoKey>) {}
  public async encryptStoredBytes(bytes: Uint8Array): Promise<Uint8Array> {
    const key = await this.keyPromise;
    const iv = randomBytes(STORAGE_ENCRYPTION_IV_BYTES);
    const cryptoApi = requireCryptoApi();
    const encrypted = await cryptoApi.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv)
      },
      key,
      toArrayBuffer(bytes)
    );

    return concatBytes(STORAGE_ENCRYPTION_MAGIC, iv, new Uint8Array(encrypted));
  }

  public async decryptStoredBytes(bytes: Uint8Array): Promise<Uint8Array> {
    if (!looksEncryptedStorageBytes(bytes)) {
      return bytes;
    }

    const key = await this.keyPromise;
    const ivStart = STORAGE_ENCRYPTION_MAGIC.byteLength;
    const ivEnd = ivStart + STORAGE_ENCRYPTION_IV_BYTES;
    const iv = bytes.slice(ivStart, ivEnd);
    const encrypted = bytes.slice(ivEnd);
    const cryptoApi = requireCryptoApi();

    try {
      const decrypted = await cryptoApi.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: toArrayBuffer(iv)
        },
        key,
        toArrayBuffer(encrypted)
      );

      return new Uint8Array(decrypted);
    } catch {
      throw new Error("Unable to decrypt pipeline storage payload.");
    }
  }
}

type DbRow<TData> = {
  sealed?: Uint8Array;
  encrypted?: boolean;
  key: string;
  value: TData;
};

type ChunkRow = {
  encrypted?: boolean;
  key: string;
  sid: string;
  seq: number;
  value: StoredChunk;
};
type BlobRow = DbRow<StoredBlob>;
type BlobRefsRow = DbRow<string[]>;
type SessionRow = DbRow<SessionMetadata>;
type IndexRow = DbRow<StoredIndexes>;
type IntegrityRow = DbRow<HashesManifest>;

const DB_VERSION = 4;
const CHUNKS_BY_SID_SEQ_INDEX = "by-sid-seq";

export class IndexedDbPipelineStorage implements PipelineStorage {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private cipher?: StorageCipher;
  public constructor(private readonly dbName = "webblackbox-pipeline") {}

  /** Open the profile store with a persistent, non-extractable Web Crypto key. */
  public static async openEncrypted(dbName: string): Promise<IndexedDbPipelineStorage> {
    const storage = new IndexedDbPipelineStorage(dbName);
    const db = await storage.db();
    const keyId = "recording-key";
    let key = (await storage.get<DbRow<CryptoKey>>("keys", keyId))?.value;
    if (!key) {
      const candidate = await requireCryptoApi().subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
      key = await runTransaction(db, "keys", "readwrite", async (store) => {
        const current = await requestToPromise<DbRow<CryptoKey> | undefined>(store.get(keyId));
        if (current) return current.value;
        store.put({ key: keyId, value: candidate });
        return candidate;
      });
    }
    storage.cipher = new StorageCipher(Promise.resolve(key));
    await storage.encryptLegacyRows();
    return storage;
  }

  private async sealMetadata<T>(value: T): Promise<Uint8Array> {
    return this.cipher!.encryptStoredBytes(new TextEncoder().encode(JSON.stringify(value)));
  }

  private async readMetadata<T>(row: DbRow<T>): Promise<T> {
    return row.sealed && this.cipher
      ? (JSON.parse(
          new TextDecoder().decode(await this.cipher.decryptStoredBytes(row.sealed))
        ) as T)
      : row.value;
  }

  private async sessionRow(metadata: SessionMetadata): Promise<SessionRow> {
    if (!this.cipher) return { key: metadata.sid, value: metadata };
    const { sid, startedAt, mode, tabId, endedAt } = metadata;
    return {
      key: sid,
      value: { sid, startedAt, mode, tabId, endedAt, url: "", tags: [] },
      sealed: await this.sealMetadata(metadata)
    };
  }

  private async indexRow(sid: string, indexes: StoredIndexes): Promise<IndexRow> {
    return this.cipher
      ? { key: sid, value: EMPTY_INDEXES, sealed: await this.sealMetadata(indexes) }
      : { key: sid, value: indexes };
  }

  private async readBytes<T extends StoredBlob | StoredChunk>(row: {
    value: T;
    encrypted?: boolean;
  }): Promise<T> {
    return this.cipher && row.encrypted
      ? { ...row.value, bytes: await this.cipher.decryptStoredBytes(row.value.bytes) }
      : row.value;
  }

  private async encryptLegacyRows(): Promise<void> {
    const db = await this.db();
    if (await this.get("keys", "sealed-v1")) return;
    for (const name of ["sessions", "chunks", "blobs", "indexes"] as const) {
      const keys = await runTransaction(db, name, "readonly", (store) =>
        requestToPromise(store.getAllKeys())
      );
      for (const key of keys) {
        const row = await this.get<SessionRow | ChunkRow | BlobRow | IndexRow>(name, String(key));
        if (!row || ("sealed" in row && row.sealed) || row.encrypted) continue;
        const replacement =
          name === "sessions"
            ? await this.sessionRow((row as SessionRow).value)
            : name === "indexes"
              ? await this.indexRow(row.key, (row as IndexRow).value)
              : undefined;
        const bytes = replacement
          ? undefined
          : await this.cipher!.encryptStoredBytes((row.value as StoredBlob | StoredChunk).bytes);
        await runTransaction(db, name, "readwrite", async (store) => {
          const current = await requestToPromise<DbRow<StoredBlob> | undefined>(store.get(key));
          if (!current || current.encrypted || current.sealed) return;
          store.put(
            replacement ?? { ...current, encrypted: true, value: { ...current.value, bytes } }
          );
        });
      }
    }
    await this.put("keys", { key: "sealed-v1", value: true });
  }

  public async putSession(metadata: SessionMetadata): Promise<void> {
    await this.put<SessionRow>("sessions", await this.sessionRow(metadata), {
      allowQuotaRecovery: true,
      protectedSid: metadata.sid
    });
  }

  public async listSessions(): Promise<SessionMetadata[]> {
    const rows = await this.getAll<SessionRow>("sessions");
    return Promise.all(rows.map((row) => this.readMetadata(row)));
  }

  public async getStoredSessionStats(sid: string) {
    const db = await this.db();
    return runTransaction(
      db,
      "chunks",
      "readonly",
      (store) =>
        new Promise<{ eventCount: number; sizeBytes: number; lastEventAt: number }>(
          (resolve, reject) => {
            const stats = { eventCount: 0, sizeBytes: 0, lastEventAt: 0 };
            const request = store.indexNames.contains(CHUNKS_BY_SID_SEQ_INDEX)
              ? store
                  .index(CHUNKS_BY_SID_SEQ_INDEX)
                  .openCursor(IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]))
              : store.openCursor();
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
              const cursor = request.result;
              if (!cursor) {
                resolve(stats);
                return;
              }
              const chunk = (cursor.value as ChunkRow).value;
              if (chunk.sid === sid) {
                stats.eventCount += chunk.meta.eventCount;
                stats.sizeBytes += chunk.meta.byteLength;
                stats.lastEventAt = Math.max(stats.lastEventAt, chunk.meta.tEnd);
              }
              cursor.continue();
            };
          }
        )
    );
  }

  public async getSession(sid: string): Promise<SessionMetadata | undefined> {
    const row = await this.get<SessionRow>("sessions", sid);
    return row && this.readMetadata(row);
  }

  public async putChunk(chunk: StoredChunk): Promise<void> {
    await this.put<ChunkRow>(
      "chunks",
      {
        key: this.chunkKey(chunk.sid, chunk.meta.chunkId),
        sid: chunk.sid,
        seq: chunk.meta.seq,
        encrypted: Boolean(this.cipher),
        value: this.cipher
          ? { ...chunk, bytes: await this.cipher.encryptStoredBytes(chunk.bytes) }
          : chunk
      },
      {
        allowQuotaRecovery: true,
        protectedSid: chunk.sid
      }
    );
  }

  public async listChunks(sid: string): Promise<StoredChunk[]> {
    const db = await this.db();

    const rows = await runTransaction(db, "chunks", "readonly", (store) => {
      if (!store.indexNames.contains(CHUNKS_BY_SID_SEQ_INDEX)) {
        return requestToPromise<ChunkRow[]>(store.getAll()).then((rows) =>
          rows
            .filter((row) => row.value.sid === sid)
            .sort((a, b) => a.value.meta.seq - b.value.meta.seq)
        );
      }
      const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
      return requestToPromise<ChunkRow[]>(store.index(CHUNKS_BY_SID_SEQ_INDEX).getAll(range));
    });
    return Promise.all(rows.map((row) => this.readBytes(row)));
  }

  public async getLatestChunkMeta(sid: string): Promise<ChunkTimeIndexEntry | undefined> {
    const db = await this.db();

    return runTransaction(db, "chunks", "readonly", (store) => {
      if (!store.indexNames.contains(CHUNKS_BY_SID_SEQ_INDEX)) {
        return requestToPromise<ChunkRow[]>(store.getAll()).then((rows) => {
          const latest = rows
            .map((row) => row.value)
            .filter((chunk) => chunk.sid === sid)
            .sort((left, right) => right.meta.seq - left.meta.seq)[0];

          return latest?.meta;
        });
      }

      const index = store.index(CHUNKS_BY_SID_SEQ_INDEX);
      const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
      return firstCursorValue<ChunkRow>(index.openCursor(range, "prev")).then(
        (row) => row?.value.meta
      );
    });
  }

  public async getChunk(sid: string, chunkId: string): Promise<StoredChunk | undefined> {
    const row = await this.get<ChunkRow>("chunks", this.chunkKey(sid, chunkId));
    return row && this.readBytes(row);
  }

  public async putBlob(blob: StoredBlob, sidHint?: string): Promise<void> {
    const trackingSid = normalizeTrackingSid(sidHint);
    const stored = this.cipher
      ? { ...blob, bytes: await this.cipher.encryptStoredBytes(blob.bytes) }
      : blob;
    const db = await this.db();
    await this.withQuotaRecovery(
      () =>
        runTransaction(
          db,
          "blobs",
          "readwrite",
          async (store) => {
            const refs = store.transaction.objectStore("blobRefs");
            if (trackingSid && SHA256_HEX_PATTERN.test(blob.hash)) {
              const row = await requestToPromise<BlobRefsRow | undefined>(refs.get(trackingSid));
              if (row?.value.includes(blob.hash)) return;
              refs.put({ key: trackingSid, value: [...(row?.value ?? []), blob.hash] });
            }
            const row = await requestToPromise<BlobRow | undefined>(store.get(blob.hash));
            store.put({
              key: blob.hash,
              encrypted: row?.encrypted ?? Boolean(this.cipher),
              value: row ? { ...row.value, refCount: row.value.refCount + 1 } : stored
            });
          },
          ["blobRefs"]
        ),
      true,
      trackingSid ?? undefined
    );
  }

  public async getBlob(hash: string): Promise<StoredBlob | undefined> {
    const row = await this.get<BlobRow>("blobs", hash);
    return row && this.readBytes(row);
  }

  public async listBlobs(): Promise<StoredBlob[]> {
    const rows = await this.getAll<BlobRow>("blobs");
    return Promise.all(rows.map((row) => this.readBytes(row)));
  }

  public async putIndexes(sid: string, indexes: StoredIndexes): Promise<void> {
    await this.put<IndexRow>("indexes", await this.indexRow(sid, indexes), {
      allowQuotaRecovery: true,
      protectedSid: sid
    });
  }

  public async getIndexes(sid: string): Promise<StoredIndexes> {
    const row = await this.get<IndexRow>("indexes", sid);
    return row ? this.readMetadata(row) : EMPTY_INDEXES;
  }

  public async putIntegrity(sid: string, manifest: HashesManifest): Promise<void> {
    await this.put<IntegrityRow>(
      "integrity",
      {
        key: sid,
        value: manifest
      },
      {
        allowQuotaRecovery: true,
        protectedSid: sid
      }
    );
  }

  public async getIntegrity(sid: string): Promise<HashesManifest | undefined> {
    const row = await this.get<IntegrityRow>("integrity", sid);
    return row?.value;
  }

  public async deleteSession(sid: string, blobHashes: string[] = []): Promise<void> {
    const db = await this.db();
    await runTransaction(
      db,
      "sessions",
      "readwrite",
      async (sessions) => {
        const tx = sessions.transaction;
        const refs = tx.objectStore("blobRefs");
        const blobs = tx.objectStore("blobs");
        const owner = await requestToPromise<BlobRefsRow | undefined>(refs.get(sid));
        const session = await requestToPromise(sessions.getKey(sid));
        if (!owner && session === undefined) return;
        const chunks = tx.objectStore("chunks");
        let legacyHashes = blobHashes;
        if (chunks.indexNames.contains(CHUNKS_BY_SID_SEQ_INDEX)) {
          const index = chunks.index(CHUNKS_BY_SID_SEQ_INDEX);
          const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
          if (!owner && !legacyHashes.length) {
            const rows = await requestToPromise<ChunkRow[]>(index.getAll(range));
            legacyHashes = [...collectBlobHashesFromChunks(rows.map((row) => row.value))];
          }
          await deleteByCursor(index.openCursor(range));
        } else {
          const rows = (await requestToPromise<ChunkRow[]>(chunks.getAll())).filter(
            (row) => row.value.sid === sid
          );
          if (!owner && !legacyHashes.length)
            legacyHashes = [...collectBlobHashesFromChunks(rows.map((row) => row.value))];
          for (const row of rows) chunks.delete(row.key);
        }
        refs.delete(sid);
        const hashes = mergeBlobHashes(legacyHashes, owner?.value ?? []);
        if (hashes.length) {
          // Older releases could undercount simultaneous owners. Preserve every surviving owner.
          const remaining = new Map<string, number>();
          for (const row of await requestToPromise<BlobRefsRow[]>(refs.getAll())) {
            for (const hash of row.value) remaining.set(hash, (remaining.get(hash) ?? 0) + 1);
          }
          for (const hash of hashes) {
            const row = await requestToPromise<BlobRow | undefined>(blobs.get(hash));
            if (!row) continue;
            const refCount = Math.max(row.value.refCount - 1, remaining.get(hash) ?? 0);
            if (refCount > 0) blobs.put({ ...row, value: { ...row.value, refCount } });
            else blobs.delete(hash);
          }
        }
        tx.objectStore("indexes").delete(sid);
        tx.objectStore("integrity").delete(sid);
        sessions.delete(sid);
      },
      ["chunks", "indexes", "integrity", "blobRefs", "blobs"]
    );
  }

  private chunkKey(sid: string, chunkId: string): string {
    return `${sid}:${chunkId}`;
  }

  private async db(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = this.open();
    }

    return this.dbPromise;
  }

  private async put<TRow>(
    storeName: string,
    value: TRow,
    options: {
      allowQuotaRecovery?: boolean;
      protectedSid?: string;
    } = {}
  ): Promise<void> {
    const db = await this.db();
    await this.withQuotaRecovery(
      () =>
        runTransaction(db, storeName, "readwrite", (store) => {
          store.put(value);
        }),
      options.allowQuotaRecovery === true,
      options.protectedSid
    );
  }

  private async withQuotaRecovery(
    write: () => Promise<void>,
    allowRecovery: boolean,
    protectedSid?: string
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await write();
        return;
      } catch (error) {
        if (
          !allowRecovery ||
          !isQuotaExceededError(error) ||
          attempt >= MAX_QUOTA_RECOVERY_ATTEMPTS ||
          !(await this.recoverQuotaPressure(protectedSid))
        )
          throw error;
      }
    }
  }

  private async get<TRow>(storeName: string, key: string): Promise<TRow | undefined> {
    const db = await this.db();

    return runTransaction(db, storeName, "readonly", (store) => {
      return requestToPromise<TRow | undefined>(store.get(key));
    });
  }

  private async getAll<TRow>(storeName: string): Promise<TRow[]> {
    const db = await this.db();

    return runTransaction(db, storeName, "readonly", (store) => {
      return requestToPromise<TRow[]>(store.getAll());
    });
  }

  private async recoverQuotaPressure(protectedSid?: string): Promise<boolean> {
    const before = await getNavigatorStorageEstimate();
    const evictedSid = await this.evictOldestSession(protectedSid);

    if (!evictedSid) {
      console.warn(
        "[WebBlackbox] IndexedDB quota pressure detected, no evictable sessions remain",
        {
          protectedSid,
          usage: before?.usage ?? null,
          quota: before?.quota ?? null
        }
      );
      return false;
    }

    const after = await getNavigatorStorageEstimate();

    console.warn("[WebBlackbox] IndexedDB quota pressure detected, evicted oldest session", {
      evictedSid,
      protectedSid,
      usageBefore: before?.usage ?? null,
      usageAfter: after?.usage ?? null,
      quota: after?.quota ?? before?.quota ?? null
    });

    return true;
  }

  private async evictOldestSession(protectedSid?: string): Promise<string | null> {
    const rows = await this.getAll<SessionRow>("sessions");
    const candidates = rows
      .map((row) => row.value)
      .filter((session) => session.sid !== protectedSid)
      .sort((left, right) => left.startedAt - right.startedAt);
    const oldest = candidates[0];

    if (!oldest) {
      return null;
    }

    await this.deleteSession(oldest.sid);
    return oldest.sid;
  }

  private open(): Promise<IDBDatabase> {
    if (!globalThis.indexedDB) {
      return Promise.reject(new Error("indexedDB is unavailable in this runtime"));
    }

    return new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;

        for (const storeName of [
          "sessions",
          "chunks",
          "blobs",
          "blobRefs",
          "keys",
          "indexes",
          "integrity"
        ]) {
          if (!db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: "key" });
          }
        }

        const transaction = request.transaction;
        const chunksStore = transaction?.objectStore("chunks");

        if (chunksStore && !chunksStore.indexNames.contains(CHUNKS_BY_SID_SEQ_INDEX)) {
          chunksStore.createIndex(CHUNKS_BY_SID_SEQ_INDEX, ["sid", "seq"], { unique: false });
        }
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        reject(request.error ?? new Error("Failed to open IndexedDB"));
      };
    });
  }
}

function isQuotaExceededError(error: unknown): boolean {
  const DomException = globalThis.DOMException;

  if (!DomException || !(error instanceof DomException)) {
    return false;
  }

  return error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED";
}

async function getNavigatorStorageEstimate(): Promise<{ usage?: number; quota?: number } | null> {
  const estimate = globalThis.navigator?.storage?.estimate;

  if (typeof estimate !== "function") {
    return null;
  }

  try {
    const value = await estimate.call(globalThis.navigator.storage);
    return {
      usage: typeof value.usage === "number" ? value.usage : undefined,
      quota: typeof value.quota === "number" ? value.quota : undefined
    };
  } catch {
    return null;
  }
}

function collectBlobHashesFromChunks(chunks: StoredChunk[]): Set<string> {
  const hashes = new Set<string>();

  for (const chunk of chunks) {
    try {
      const events = decodeEventsNdjson(chunk.bytes);

      for (const event of events) {
        collectBlobHashesFromUnknown(event.data, hashes);
      }
    } catch {
      continue;
    }
  }

  return hashes;
}

function normalizeBlobHashes(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const output = new Set<string>();

  for (const value of values) {
    if (typeof value === "string" && SHA256_HEX_PATTERN.test(value)) {
      output.add(value);
    }
  }

  return [...output];
}

function mergeBlobHashes(...sources: unknown[]): string[] {
  const output = new Set<string>();

  for (const source of sources) {
    for (const hash of normalizeBlobHashes(source)) {
      output.add(hash);
    }
  }

  return [...output];
}

function normalizeTrackingSid(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function collectBlobHashesFromUnknown(value: unknown, output: Set<string>): void {
  const stack: unknown[] = [value];

  while (stack.length > 0) {
    const current = stack.pop();

    if (typeof current === "string") {
      if (SHA256_HEX_PATTERN.test(current)) {
        output.add(current);
      }

      continue;
    }

    if (!current || typeof current !== "object") {
      continue;
    }

    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }

    for (const item of Object.values(current as Record<string, unknown>)) {
      stack.push(item);
    }
  }
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }

  return Math.floor(value);
}

function requireCryptoApi(): Crypto {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.subtle !== "undefined") {
    return globalThis.crypto;
  }

  throw new Error("Web Crypto API is required for pipeline storage encryption.");
}

function randomBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  const cryptoApi = requireCryptoApi();
  cryptoApi.getRandomValues(bytes);
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;

  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }

  return output;
}

function looksEncryptedStorageBytes(bytes: Uint8Array): boolean {
  const expectedLength = STORAGE_ENCRYPTION_MAGIC.byteLength + STORAGE_ENCRYPTION_IV_BYTES + 1;

  if (bytes.byteLength < expectedLength) {
    return false;
  }

  for (let index = 0; index < STORAGE_ENCRYPTION_MAGIC.byteLength; index += 1) {
    if (bytes[index] !== STORAGE_ENCRYPTION_MAGIC[index]) {
      return false;
    }
  }

  return true;
}

async function runTransaction<TResult>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  handler: (store: IDBObjectStore) => TResult | Promise<TResult>,
  additionalStores: string[] = []
): Promise<TResult> {
  const transaction = db.transaction([storeName, ...additionalStores], mode);
  const store = transaction.objectStore(storeName);
  const completed = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });

  try {
    const [result] = await Promise.all([Promise.resolve().then(() => handler(store)), completed]);
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      /* The transaction may already have aborted. */
    }
    await completed.catch(() => undefined);
    throw error;
  }
}

function requestToPromise<TResult>(request: IDBRequest<TResult>): Promise<TResult> {
  return new Promise<TResult>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = () => {
      reject(request.error ?? new Error("IndexedDB request failed"));
    };
  });
}

function deleteByCursor(request: IDBRequest<IDBCursorWithValue | null>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    request.onerror = () => {
      reject(request.error ?? new Error("IndexedDB cursor iteration failed"));
    };

    request.onsuccess = () => {
      const cursor = request.result;

      if (!cursor) {
        resolve();
        return;
      }

      cursor.delete();
      cursor.continue();
    };
  });
}

function firstCursorValue<TResult>(
  request: IDBRequest<IDBCursorWithValue | null>
): Promise<TResult | undefined> {
  return new Promise<TResult | undefined>((resolve, reject) => {
    request.onerror = () => {
      reject(request.error ?? new Error("IndexedDB cursor iteration failed"));
    };

    request.onsuccess = () => {
      const cursor = request.result;
      resolve((cursor?.value as TResult | undefined) ?? undefined);
    };
  });
}
