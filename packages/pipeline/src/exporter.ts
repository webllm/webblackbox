import JSZip from "jszip";

import {
  ARCHIVE_INTEGRITY_PATH,
  ArchiveDecompressionLimitError,
  assertArchiveDecompressionLimits,
  assertArchiveEntrySizes,
  assertEncryptedArchiveCoverage,
  inferBlobFileExtension,
  readArchiveEntryBytes,
  resolveArchiveDecompressionLimits
} from "@webblackbox/protocol";

import type {
  ArchiveDecompressionLimits,
  ChunkCodec,
  ChunkTimeIndexEntry,
  ExportEncryption,
  ExportManifest,
  HashesManifest,
  InvertedIndexEntry,
  PrivacyManifest,
  RequestIndexEntry,
  WebBlackboxEvent
} from "@webblackbox/protocol";

import { decodeChunkBytes, decodeEventsNdjson } from "./codec.js";
import { sha256Hex } from "./hash.js";
import type { StoredBlob, StoredChunk } from "./storage.js";

export type ExportBundleInput = {
  manifest: ExportManifest;
  chunks: StoredChunk[];
  blobs: StoredBlob[];
  timeIndex: ChunkTimeIndexEntry[];
  requestIndex: RequestIndexEntry[];
  invertedIndex: InvertedIndexEntry[];
  privacyManifest: PrivacyManifest;
};

export type ExportBundleOutput = {
  bytes: Uint8Array;
  integrity: HashesManifest;
};

export type ArchiveExportOptions = {
  passphrase?: string;
  /**
   * Read budget the archive must fit. Export fails rather than produce an
   * archive that readers using these limits would refuse to open.
   */
  limits?: Partial<ArchiveDecompressionLimits>;
};

export type ArchiveReadOptions = {
  passphrase?: string;
  limits?: Partial<ArchiveDecompressionLimits>;
};

const ENCRYPTION_KEY_DERIVATION_ITERATIONS = 120_000;
const AES_GCM_IV_BYTES = 12;
const LARGE_ARCHIVE_STORE_THRESHOLD_BYTES = 128 * 1024 * 1024;

export async function createWebBlackboxArchive(
  input: ExportBundleInput,
  options: ArchiveExportOptions = {}
): Promise<ExportBundleOutput> {
  const zip = new JSZip();
  const fileHashes: Record<string, string> = {};
  const entrySizes: Array<[string, number]> = [];
  const encryption = options.passphrase
    ? await createArchiveEncryptionState(options.passphrase)
    : null;

  for (const chunk of input.chunks) {
    const path = `events/${chunk.meta.chunkId}.ndjson`;
    const bytes = encryption ? await encryptForArchive(path, chunk.bytes, encryption) : chunk.bytes;
    zip.file(path, bytes);
    fileHashes[path] = await sha256Hex(bytes);
    entrySizes.push([path, bytes.byteLength]);
  }

  for (const [path, value] of [
    ["index/time.json", input.timeIndex],
    ["index/req.json", input.requestIndex],
    ["index/inv.json", input.invertedIndex],
    ["privacy/manifest.json", input.privacyManifest]
  ] as const) {
    entrySizes.push([path, await addJsonFile(zip, path, value, fileHashes, encryption)]);
  }

  if (encryption && input.manifest.site.title) {
    const path = "privacy/site.json";
    entrySizes.push([
      path,
      await addJsonFile(zip, path, { title: input.manifest.site.title }, fileHashes, encryption)
    ]);
  }

  for (const blob of input.blobs) {
    const extension = inferBlobFileExtension(blob.mime);
    const path = `blobs/sha256-${blob.hash}.${extension}`;
    const bytes = encryption ? await encryptForArchive(path, blob.bytes, encryption) : blob.bytes;
    zip.file(path, bytes);
    fileHashes[path] = await sha256Hex(bytes);
    entrySizes.push([path, bytes.byteLength]);
  }

  // Reserve the integrity manifest's IV before sealing manifest.json, so the
  // encryption map it carries already covers the hash list. Encrypting that list
  // is what makes an encrypted archive tamper-evident: without the passphrase an
  // attacker cannot rewrite it to match injected or removed entries.
  const integrityIv = encryption ? reserveArchiveIv(ARCHIVE_INTEGRITY_PATH, encryption) : null;

  const manifest: ExportManifest = encryption
    ? {
        ...input.manifest,
        site: { origin: input.manifest.site.origin },
        encryption: encryption.meta
      }
    : input.manifest;

  entrySizes.push(["manifest.json", await addJsonFile(zip, "manifest.json", manifest, fileHashes)]);

  const manifestHash = fileHashes["manifest.json"] ?? "";
  const integrity: HashesManifest = {
    manifestSha256: manifestHash,
    files: {
      ...fileHashes
    }
  };

  const integrityBytes = new TextEncoder().encode(JSON.stringify(integrity, null, 2));
  const storedIntegrityBytes =
    encryption && integrityIv
      ? await encryptBytes(integrityBytes, encryption.key, integrityIv)
      : integrityBytes;
  zip.file(ARCHIVE_INTEGRITY_PATH, storedIntegrityBytes);
  entrySizes.push([ARCHIVE_INTEGRITY_PATH, storedIntegrityBytes.byteLength]);

  try {
    assertArchiveEntrySizes(entrySizes, options.limits);
  } catch (error) {
    if (error instanceof ArchiveDecompressionLimitError) {
      throw new ArchiveDecompressionLimitError(
        `${error.message} WebBlackbox readers refuse such archives by default; ` +
          "export a shorter time window or set maxArchiveBytes."
      );
    }

    throw error;
  }

  const estimatedPayloadBytes = estimateArchivePayloadBytes(input);
  const preferStore =
    Boolean(encryption) || estimatedPayloadBytes >= LARGE_ARCHIVE_STORE_THRESHOLD_BYTES;
  const bytes = await zip.generateAsync({
    type: "uint8array",
    compression: preferStore ? "STORE" : "DEFLATE",
    compressionOptions: preferStore ? undefined : { level: 6 }
  });

  return {
    bytes,
    integrity
  };
}

function estimateArchivePayloadBytes(input: ExportBundleInput): number {
  let total = 0;

  for (const chunk of input.chunks) {
    total += chunk.bytes.byteLength;
  }

  for (const blob of input.blobs) {
    total += blob.bytes.byteLength;
  }

  total += new TextEncoder().encode(JSON.stringify(input.manifest)).byteLength;
  total += new TextEncoder().encode(JSON.stringify(input.timeIndex)).byteLength;
  total += new TextEncoder().encode(JSON.stringify(input.requestIndex)).byteLength;
  total += new TextEncoder().encode(JSON.stringify(input.invertedIndex)).byteLength;
  total += new TextEncoder().encode(JSON.stringify(input.privacyManifest)).byteLength;

  return total;
}

export type ParsedWebBlackboxArchive = {
  manifest: ExportManifest;
  events: WebBlackboxEvent[];
  timeIndex: ChunkTimeIndexEntry[];
  requestIndex: RequestIndexEntry[];
  invertedIndex: InvertedIndexEntry[];
  privacyManifest: PrivacyManifest | null;
  integrity: HashesManifest | null;
};

export async function readWebBlackboxArchive(
  bytes: ArrayBuffer | Uint8Array,
  options: ArchiveReadOptions = {}
): Promise<ParsedWebBlackboxArchive> {
  const zip = await JSZip.loadAsync(bytes);
  const limits = resolveArchiveDecompressionLimits(options.limits);
  assertArchiveDecompressionLimits(zip.files, limits);

  const manifest = await readJson<ExportManifest>(zip, "manifest.json");
  const archiveKey = await resolveArchiveReadKey(manifest, options.passphrase);

  if (manifest.encryption) {
    assertEncryptedArchiveCoverage(zip.files, manifest.encryption.files);
  }

  const integrity = await readArchiveJson<HashesManifest>(
    zip,
    ARCHIVE_INTEGRITY_PATH,
    manifest,
    archiveKey
  );

  await verifyArchiveIntegrity(zip, integrity);
  const site = await readOptionalArchiveJson<{ title?: string }>(
    zip,
    "privacy/site.json",
    manifest,
    archiveKey
  );
  if (typeof site?.title === "string") manifest.site.title = site.title;

  const timeIndex = await readArchiveJson<ChunkTimeIndexEntry[]>(
    zip,
    "index/time.json",
    manifest,
    archiveKey
  );
  const requestIndex = await readArchiveJson<RequestIndexEntry[]>(
    zip,
    "index/req.json",
    manifest,
    archiveKey
  );
  const invertedIndex = await readArchiveJson<InvertedIndexEntry[]>(
    zip,
    "index/inv.json",
    manifest,
    archiveKey
  );
  const privacyManifest = await readOptionalArchiveJson<PrivacyManifest>(
    zip,
    "privacy/manifest.json",
    manifest,
    archiveKey
  );

  const eventEntries = Object.keys(zip.files)
    .filter((path) => path.startsWith("events/") && path.endsWith(".ndjson"))
    .sort();
  const chunkCodecById = new Map(timeIndex.map((entry) => [entry.chunkId, entry.codec] as const));

  const events: WebBlackboxEvent[] = [];
  // Chunk codecs are a second compression layer under the zip one, so decoded
  // chunks get their own share of the same budget.
  let decodeBudget = limits.maxTotalBytes;

  for (const path of eventEntries) {
    const content = await readFileBytes(zip, path);
    const decrypted = await decryptArchiveFile(path, content, manifest, archiveKey);
    const chunkId = parseChunkIdFromPath(path);
    const codec =
      (chunkId ? chunkCodecById.get(chunkId) : undefined) ?? (manifest.chunkCodec as ChunkCodec);
    const decoded = await decodeChunkBytes(
      decrypted,
      codec,
      Math.min(limits.maxEntryBytes, decodeBudget)
    );

    decodeBudget -= decoded.byteLength;

    if (decodeBudget < 0) {
      throw new ArchiveDecompressionLimitError(
        `Archive event chunks decode to more than the ${limits.maxTotalBytes} byte limit.`
      );
    }

    events.push(...decodeEventsNdjson(decoded));
  }

  return {
    manifest,
    events,
    timeIndex,
    requestIndex,
    invertedIndex,
    privacyManifest,
    integrity
  };
}

/** Adds a JSON entry and returns the number of bytes stored for it. */
async function addJsonFile(
  zip: JSZip,
  path: string,
  value: unknown,
  fileHashes: Record<string, string>,
  encryption: ArchiveEncryptionState | null = null
): Promise<number> {
  const content = new TextEncoder().encode(JSON.stringify(value, null, 2));
  const bytes = encryption ? await encryptForArchive(path, content, encryption) : content;
  zip.file(path, bytes);
  fileHashes[path] = await sha256Hex(bytes);
  return bytes.byteLength;
}

async function readJson<TValue>(zip: JSZip, path: string): Promise<TValue> {
  const file = zip.file(path);

  if (!file) {
    throw new Error(`Archive is missing required file: ${path}`);
  }

  const content = new TextDecoder().decode(await readArchiveEntryBytes(path, file));
  return JSON.parse(content) as TValue;
}

async function readArchiveJson<TValue>(
  zip: JSZip,
  path: string,
  manifest: ExportManifest,
  archiveKey: CryptoKey | null
): Promise<TValue> {
  const content = await readArchiveFileText(zip, path, manifest, archiveKey);
  return JSON.parse(content) as TValue;
}

async function readOptionalArchiveJson<TValue>(
  zip: JSZip,
  path: string,
  manifest: ExportManifest,
  archiveKey: CryptoKey | null
): Promise<TValue | null> {
  if (!zip.file(path)) {
    return null;
  }

  return readArchiveJson<TValue>(zip, path, manifest, archiveKey);
}

async function readArchiveFileText(
  zip: JSZip,
  path: string,
  manifest: ExportManifest,
  archiveKey: CryptoKey | null
): Promise<string> {
  const bytes = await readFileBytes(zip, path);
  const decrypted = await decryptArchiveFile(path, bytes, manifest, archiveKey);
  return new TextDecoder().decode(decrypted);
}

async function verifyArchiveIntegrity(zip: JSZip, integrity: HashesManifest): Promise<void> {
  assertArchiveFileSet(zip, integrity);

  const manifestBytes = await readFileBytes(zip, "manifest.json");
  const manifestHash = await sha256Hex(manifestBytes);

  if (manifestHash !== integrity.manifestSha256) {
    throw new Error("Archive integrity mismatch for manifest.json");
  }

  for (const [path, expectedHash] of Object.entries(integrity.files)) {
    const actualHash = await sha256Hex(await readFileBytes(zip, path));

    if (actualHash !== expectedHash) {
      throw new Error(`Archive integrity mismatch for ${path}`);
    }
  }
}

function assertArchiveFileSet(zip: JSZip, integrity: HashesManifest): void {
  const actualPaths = Object.entries(zip.files)
    .filter(([, file]) => !file.dir)
    .map(([path]) => path)
    .filter((path) => path !== ARCHIVE_INTEGRITY_PATH)
    .sort();
  const expectedPaths = Object.keys(integrity.files).sort();

  if (actualPaths.length !== expectedPaths.length) {
    throw new Error("Archive integrity manifest does not match archive contents.");
  }

  for (let index = 0; index < actualPaths.length; index += 1) {
    if (actualPaths[index] !== expectedPaths[index]) {
      throw new Error("Archive integrity manifest does not match archive contents.");
    }
  }
}

async function readFileBytes(zip: JSZip, path: string): Promise<Uint8Array> {
  const file = zip.file(path);

  if (!file) {
    throw new Error(`Archive is missing required file: ${path}`);
  }

  return readArchiveEntryBytes(path, file);
}

type ArchiveEncryptionState = {
  key: CryptoKey;
  meta: ExportEncryption;
};

async function createArchiveEncryptionState(passphrase: string): Promise<ArchiveEncryptionState> {
  const salt = randomBytes(16);
  const key = await deriveArchiveKey(
    passphrase,
    salt,
    ENCRYPTION_KEY_DERIVATION_ITERATIONS,
    "encrypt"
  );

  return {
    key,
    meta: {
      algorithm: "AES-GCM",
      kdf: {
        name: "PBKDF2",
        hash: "SHA-256",
        iterations: ENCRYPTION_KEY_DERIVATION_ITERATIONS,
        saltBase64: toBase64(salt)
      },
      files: {}
    }
  };
}

function reserveArchiveIv(path: string, state: ArchiveEncryptionState): Uint8Array {
  const iv = randomBytes(AES_GCM_IV_BYTES);

  state.meta.files[path] = {
    ivBase64: toBase64(iv)
  };

  return iv;
}

async function encryptForArchive(
  path: string,
  bytes: Uint8Array,
  state: ArchiveEncryptionState
): Promise<Uint8Array> {
  return encryptBytes(bytes, state.key, reserveArchiveIv(path, state));
}

async function resolveArchiveReadKey(
  manifest: ExportManifest,
  passphrase?: string
): Promise<CryptoKey | null> {
  const encryption = manifest.encryption;

  if (!encryption) {
    return null;
  }

  if (!passphrase) {
    throw new Error("Archive is encrypted. Provide a passphrase to read it.");
  }

  return deriveArchiveKey(
    passphrase,
    fromBase64(encryption.kdf.saltBase64),
    encryption.kdf.iterations,
    "decrypt"
  );
}

async function decryptArchiveFile(
  path: string,
  bytes: Uint8Array,
  manifest: ExportManifest,
  archiveKey: CryptoKey | null
): Promise<Uint8Array> {
  const encryption = manifest.encryption;

  if (!encryption) {
    return bytes;
  }

  const fileMeta = encryption.files[path];

  if (!fileMeta) {
    return bytes;
  }

  if (!archiveKey) {
    throw new Error("Archive is encrypted. Missing decryption key.");
  }

  try {
    return await decryptBytes(bytes, archiveKey, fromBase64(fileMeta.ivBase64));
  } catch {
    throw new Error("Unable to decrypt archive content. The passphrase may be invalid.");
  }
}

async function deriveArchiveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usage: "encrypt" | "decrypt"
): Promise<CryptoKey> {
  const cryptoApi = requireCryptoApi();
  const baseKey = await cryptoApi.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return cryptoApi.subtle.deriveKey(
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
    [usage]
  );
}

async function encryptBytes(
  bytes: Uint8Array,
  key: CryptoKey,
  iv: Uint8Array
): Promise<Uint8Array> {
  const cryptoApi = requireCryptoApi();
  const source = new Uint8Array(bytes.byteLength);
  source.set(bytes);
  const encrypted = await cryptoApi.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv)
    },
    key,
    toArrayBuffer(source)
  );

  return new Uint8Array(encrypted);
}

async function decryptBytes(
  bytes: Uint8Array,
  key: CryptoKey,
  iv: Uint8Array
): Promise<Uint8Array> {
  const cryptoApi = requireCryptoApi();
  const source = new Uint8Array(bytes.byteLength);
  source.set(bytes);
  const decrypted = await cryptoApi.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv)
    },
    key,
    toArrayBuffer(source)
  );

  return new Uint8Array(decrypted);
}

function randomBytes(size: number): Uint8Array {
  const cryptoApi = requireCryptoApi();
  const bytes = new Uint8Array(size);
  cryptoApi.getRandomValues(bytes);
  return bytes;
}

function requireCryptoApi(): Crypto {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.subtle !== "undefined") {
    return globalThis.crypto;
  }

  throw new Error("Web Crypto API is required for archive encryption.");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toBase64(bytes: Uint8Array): string {
  if (typeof btoa === "function") {
    let binary = "";

    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }

    return btoa(binary);
  }

  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }

  throw new Error("Base64 encoding is unavailable in this environment.");
}

function fromBase64(value: string): Uint8Array {
  if (typeof atob === "function") {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }

    return bytes;
  }

  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(value, "base64"));
  }

  throw new Error("Base64 decoding is unavailable in this environment.");
}

function parseChunkIdFromPath(path: string): string | null {
  const match = /^events\/(.+)\.ndjson$/.exec(path);
  return match?.[1] ?? null;
}
