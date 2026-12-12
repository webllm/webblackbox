import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

import {
  ArchiveDecompressionLimitError,
  DEFAULT_ARCHIVE_DECOMPRESSION_LIMITS,
  DEFAULT_CAPTURE_POLICY,
  type SessionMetadata,
  type WebBlackboxEvent
} from "@webblackbox/protocol";

import { decodeChunkEvents } from "./codec.js";
import { createWebBlackboxArchive, readWebBlackboxArchive } from "./exporter.js";
import { FlightRecorderPipeline } from "./pipeline.js";
import {
  derivePipelineStorageKey,
  EncryptedPipelineStorage,
  MemoryPipelineStorage
} from "./storage.js";

const SESSION: SessionMetadata = {
  sid: "S-test",
  tabId: 1,
  startedAt: Date.now(),
  mode: "lite",
  url: "https://example.com",
  tags: []
};
const FULL_EXPORT_OPTIONS = {
  includeScreenshots: true,
  includeScreenRecordings: true,
  maxArchiveBytes: null,
  recentWindowMs: null
} as const;
const TRUSTED_SYNTHETIC_EVIDENCE_REF = "synthetic-fixture:pipeline-export-0001";
const TRUSTED_LOCAL_DEBUG_EVIDENCE_REF = "local-attestation:low-risk-override-0001";

function createEvent(
  id: string,
  type: WebBlackboxEvent["type"],
  t: number,
  data?: WebBlackboxEvent["data"]
): WebBlackboxEvent {
  return {
    v: 1,
    sid: SESSION.sid,
    tab: 1,
    t,
    mono: t,
    type,
    id,
    privacy: {
      category: type.startsWith("network.")
        ? "network"
        : type.startsWith("screen.recording.")
          ? "screenRecordings"
          : type.startsWith("screen.")
            ? "screenshots"
            : type.startsWith("console.")
              ? "console"
              : type.startsWith("storage.")
                ? "storage"
                : type.startsWith("dom.")
                  ? "dom"
                  : type.startsWith("perf.")
                    ? "performance"
                    : "actions",
      sensitivity:
        type === "screen.screenshot" ||
        type.startsWith("screen.recording.") ||
        type === "network.body" ||
        type.startsWith("storage.")
          ? "high"
          : "low",
      redacted: true
    },
    data: data ?? {
      reqId: "R-1",
      message: "hello"
    }
  };
}

async function readStoredEventIds(storage: MemoryPipelineStorage, sid: string): Promise<string[]> {
  const chunks = await storage.listChunks(sid);
  const ids: string[] = [];

  // Persistent storage keys chunks by id, so a repeated id would silently
  // overwrite an earlier chunk there even though this in-memory store keeps both.
  expect(new Set(chunks.map((chunk) => chunk.meta.chunkId)).size).toBe(chunks.length);

  for (const chunk of chunks) {
    const events = await decodeChunkEvents(chunk.bytes, chunk.meta.codec);
    ids.push(...events.map((event) => event.id));
  }

  return ids;
}

async function exportEncryptedFixture(passphrase: string): Promise<Uint8Array> {
  const storage = new MemoryPipelineStorage();
  const pipeline = new FlightRecorderPipeline({
    session: SESSION,
    storage,
    maxChunkBytes: 128
  });

  await pipeline.start();
  await pipeline.ingest(createEvent("E-enc-1", "user.click", 100));
  await pipeline.ingest(createEvent("E-enc-2", "network.request", 120));

  const exported = await pipeline.exportBundle({ ...FULL_EXPORT_OPTIONS, passphrase });
  return exported.bytes;
}

async function rewritePlaintextIntegrity(zip: JSZip): Promise<Uint8Array> {
  const files: Record<string, string> = {};

  for (const [path, file] of Object.entries(zip.files)) {
    if (file.dir || path === "integrity/hashes.json") {
      continue;
    }

    files[path] = createHash("sha256")
      .update(await file.async("uint8array"))
      .digest("hex");
  }

  zip.file(
    "integrity/hashes.json",
    JSON.stringify({ manifestSha256: files["manifest.json"], files })
  );
  return zip.generateAsync({ type: "uint8array" });
}

function createNoisyPayload(size: number, seed: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789-_";
  let state = ((seed + 1) * 48_271) % 2_147_483_647;
  let output = "";

  for (let index = 0; index < size; index += 1) {
    state = (state * 48_271) % 2_147_483_647;
    const cursor = state % chars.length;
    output += chars[cursor] ?? "x";
  }

  return output;
}

describe("pipeline", () => {
  it("rejects events without privacy classification", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 100
    });
    const event = createEvent("E-no-privacy", "user.click", 1);

    await pipeline.start();
    delete event.privacy;

    await expect(pipeline.ingest(event)).rejects.toThrow(/missing privacy classification/i);
  });

  it("chunks events and builds request index", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 100
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-1", "network.request", 1));
    await pipeline.ingest(createEvent("E-2", "network.response", 2));
    await pipeline.flush();
    await pipeline.finalizeIndexes();

    const chunks = await storage.listChunks(SESSION.sid);
    const indexes = await storage.getIndexes(SESSION.sid);

    expect(chunks.length).toBeGreaterThan(0);
    expect(indexes.request.some((entry) => entry.reqId === "R-1")).toBe(true);
  });

  it("indexes request ids from nested request payloads", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-nested-request-id"
      },
      storage,
      maxChunkBytes: 100
    });

    await pipeline.start();
    await pipeline.ingest(
      createEvent("E-nested-1", "network.request", 1, {
        request: {
          requestId: "R-nested-1",
          method: "GET",
          url: "https://example.com/api"
        }
      })
    );
    await pipeline.flush();
    await pipeline.finalizeIndexes();

    const indexes = await storage.getIndexes("S-nested-request-id");

    expect(indexes.request).toContainEqual({
      reqId: "R-nested-1",
      eventIds: ["E-nested-1"]
    });
  });

  it("encodes and decodes chunk codecs when runtime support is available", async () => {
    for (const codec of ["gzip", "br", "zst"] as const) {
      const storage = new MemoryPipelineStorage();
      const pipeline = new FlightRecorderPipeline({
        session: {
          ...SESSION,
          sid: `S-codec-${codec}`
        },
        storage,
        maxChunkBytes: 100,
        chunkCodec: codec
      });

      await pipeline.start();
      await pipeline.ingest(
        createEvent(`E-codec-${codec}`, "network.request", 1, {
          reqId: `R-${codec}`,
          payload: "x".repeat(5000)
        })
      );
      await pipeline.flush();

      const chunks = await storage.listChunks(`S-codec-${codec}`);
      const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
      const parsed = await readWebBlackboxArchive(exported.bytes);
      const runtimeCodec = chunks[0]?.meta.codec ?? "none";

      expect(parsed.events.some((event) => event.id === `E-codec-${codec}`)).toBe(true);
      expect(parsed.timeIndex[0]?.codec).toBe(runtimeCodec);
      expect(parsed.manifest.chunkCodec).toBe(runtimeCodec);

      if (runtimeCodec !== "none") {
        expect(runtimeCodec).toBe(codec);
      }
    }
  });

  it("sanitizes session URLs in export manifests", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-manifest-url-privacy",
        url: "https://app.example.test/users/alice@example.test/orders/123?token=secret#frag"
      },
      storage,
      maxChunkBytes: 512
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-url-privacy", "user.marker", Date.now()));
    const exported = await pipeline.exportBundle();
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.manifest.site.origin).toBe("https://app.example.test/users/:id/orders/:id");
    expect(JSON.stringify(parsed.manifest)).not.toContain("alice@example.test");
    expect(JSON.stringify(parsed.manifest)).not.toContain("token=secret");
    expect(parsed.privacyManifest?.scanner.preEncryption).toBe(true);
    expect(parsed.privacyManifest?.scanner.status).toBe("passed");
    expect(parsed.privacyManifest?.transfer).toMatchObject({
      destination: "local-download",
      archiveKeyEnvelope: "none",
      encrypted: false,
      includeScreenshots: false,
      maxArchiveBytes: 100 * 1024 * 1024,
      recentWindowMs: 20 * 60 * 1000,
      shareEligible: false
    });
    expect(parsed.privacyManifest?.totals.events).toBe(1);
    expect(parsed.integrity?.files["privacy/manifest.json"]).toMatch(/[a-f0-9]{64}/);
  });

  it("applies the default export policy when no options are passed", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-default-export-policy"
      },
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    const now = Date.now();
    const shotHash = await pipeline.putBlob("image/webp", new Uint8Array([1, 2, 3, 4]));

    await pipeline.ingest(createEvent("E-default-old", "user.click", now - 50 * 60 * 1000));
    await pipeline.ingest(
      createEvent("E-default-shot", "screen.screenshot", now - 5 * 60 * 1000, {
        shotId: shotHash,
        format: "webp",
        size: 4
      })
    );
    await pipeline.ingest(createEvent("E-default-marker", "user.marker", now, { message: "m" }));

    const exported = await pipeline.exportBundle();
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.events.map((event) => event.id)).toEqual(["E-default-marker"]);
    expect(parsed.privacyManifest?.transfer).toMatchObject({
      includeScreenshots: false,
      maxArchiveBytes: 100 * 1024 * 1024,
      recentWindowMs: 20 * 60 * 1000
    });
  });

  it("allows local export and records scanner findings when raw secrets remain", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-scanner-warning"
      },
      storage,
      maxChunkBytes: 512
    });

    await pipeline.start();
    await pipeline.ingest(
      createEvent("E-secret", "console.entry", Date.now(), {
        text: "Authorization: Bearer wbb_test_provider_token_000000000000"
      })
    );

    const exported = await pipeline.exportBundle();
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(exported.privacyManifest.scanner.status).toBe("blocked");
    expect(parsed.privacyManifest?.scanner.status).toBe("blocked");
    expect(parsed.privacyManifest?.scanner.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "bearer-token",
          path: "event:E-secret"
        })
      ])
    );
  });

  it("blocks scanner findings when strict privacy scanning is requested", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-scanner-strict"
      },
      storage,
      maxChunkBytes: 512
    });

    await pipeline.start();
    await pipeline.ingest(
      createEvent("E-secret-strict", "console.entry", Date.now(), {
        text: "Authorization: Bearer wbb_test_provider_token_000000000000"
      })
    );

    await expect(pipeline.exportBundle({ strictPrivacyScanner: true })).rejects.toThrow(
      /Privacy scanner blocked export/i
    );
  });

  it("requires encryption for real-user capture policies", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-real-user-encryption"
      },
      storage,
      maxChunkBytes: 512,
      capturePolicy: DEFAULT_CAPTURE_POLICY
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-real-user", "user.click", Date.now()));

    await expect(pipeline.exportBundle()).rejects.toThrow(/encryption is required/i);
  });

  it("allows explicit plaintext local exports for real-user capture policies", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-real-user-plaintext-local"
      },
      storage,
      maxChunkBytes: 512,
      capturePolicy: DEFAULT_CAPTURE_POLICY
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-real-user-plaintext", "user.click", Date.now()));

    const exported = await pipeline.exportBundle({
      allowPlaintextLocalExport: true
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.manifest.encryption).toBeUndefined();
    expect(parsed.privacyManifest?.encryption.archive).toBe("plaintext");
    expect(parsed.privacyManifest?.transfer).toMatchObject({
      destination: "local-download",
      archiveKeyEnvelope: "none",
      encrypted: false,
      shareEligible: false
    });
  });

  it("rejects plaintext capture-context exemptions without trusted evidence", async () => {
    for (const evidenceRef of [
      undefined,
      "local-attestation-1",
      "local-attestation:forged-local-debug-0001"
    ]) {
      const storage = new MemoryPipelineStorage();
      const pipeline = new FlightRecorderPipeline({
        session: {
          ...SESSION,
          sid: `S-plaintext-evidence-${evidenceRef ?? "missing"}`
        },
        storage,
        maxChunkBytes: 512,
        capturePolicy: {
          ...DEFAULT_CAPTURE_POLICY,
          captureContext: "local-debug",
          ...(evidenceRef ? { captureContextEvidenceRef: evidenceRef } : {}),
          encryption: {
            localAtRest: "required",
            archive: "synthetic-local-debug-exempt",
            archiveKeyEnvelope: "none"
          }
        }
      });

      await pipeline.start();
      await pipeline.ingest(createEvent(`E-${evidenceRef ?? "missing"}`, "user.click", Date.now()));

      await expect(pipeline.exportBundle()).rejects.toThrow(/trusted capture context evidence/i);
    }
  });

  it("allows plaintext synthetic exemptions with trusted evidence", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-trusted-synthetic-exemption"
      },
      storage,
      maxChunkBytes: 512,
      trustedPlaintextExemptionEvidenceRefs: [TRUSTED_SYNTHETIC_EVIDENCE_REF],
      capturePolicy: {
        ...DEFAULT_CAPTURE_POLICY,
        captureContext: "synthetic",
        captureContextEvidenceRef: TRUSTED_SYNTHETIC_EVIDENCE_REF,
        encryption: {
          localAtRest: "required",
          archive: "synthetic-local-debug-exempt",
          archiveKeyEnvelope: "none"
        }
      }
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-trusted-synthetic", "user.click", Date.now()));

    const exported = await pipeline.exportBundle();
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.manifest.encryption).toBeUndefined();
    expect(parsed.privacyManifest?.transfer?.archiveKeyEnvelope).toBe("none");
  });

  it("rejects explicit low-risk overrides when high-risk artifacts are present", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: {
        ...SESSION,
        sid: "S-low-risk-override-high-risk"
      },
      storage,
      maxChunkBytes: 512,
      trustedPlaintextExemptionEvidenceRefs: [TRUSTED_LOCAL_DEBUG_EVIDENCE_REF],
      capturePolicy: {
        ...DEFAULT_CAPTURE_POLICY,
        captureContext: "local-debug",
        captureContextEvidenceRef: TRUSTED_LOCAL_DEBUG_EVIDENCE_REF,
        encryption: {
          localAtRest: "required",
          archive: "explicit-low-risk-override",
          archiveKeyEnvelope: "none",
          overrideReasonRef: "audit-override-1"
        }
      }
    });

    await pipeline.start();
    await pipeline.ingest(
      createEvent("E-high-risk-override", "screen.screenshot", Date.now(), {
        shotId: "shot-1"
      })
    );

    await expect(pipeline.exportBundle(FULL_EXPORT_OPTIONS)).rejects.toThrow(
      /low-risk export override is not allowed/i
    );
  });

  it("ingests batches without losing index coverage", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 120
    });

    await pipeline.start();
    await pipeline.ingestBatch([
      createEvent("E-batch-1", "network.request", 11, { reqId: "R-batch" }),
      createEvent("E-batch-2", "network.response", 12, { reqId: "R-batch", status: 200 }),
      createEvent("E-batch-3", "console.entry", 13, { text: "batch" })
    ]);
    await pipeline.flush();
    await pipeline.finalizeIndexes();

    const chunks = await storage.listChunks(SESSION.sid);
    const indexes = await storage.getIndexes(SESSION.sid);

    expect(chunks.length).toBeGreaterThan(0);
    expect(indexes.request.some((entry) => entry.reqId === "R-batch")).toBe(true);
  });

  it("skips oversized hash/base64-like terms in inverted index", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 256
    });
    const shaLike = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const base64Like = "a".repeat(120);

    await pipeline.start();
    await pipeline.ingest(
      createEvent("E-inv-1", "sys.notice", Date.now(), {
        reqId: "R-inv-1",
        message: "normal-term",
        hash: shaLike,
        blob: base64Like
      })
    );
    await pipeline.flush();
    await pipeline.finalizeIndexes();

    const indexes = await storage.getIndexes(SESSION.sid);
    const terms = new Set(indexes.inverted.map((entry) => entry.term));

    expect(terms.has("normal-term")).toBe(true);
    expect(terms.has(shaLike)).toBe(false);
    expect(terms.has(base64Like)).toBe(false);
  });

  it("deduplicates blobs by sha256", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 512
    });

    await pipeline.start();
    const bytes = new TextEncoder().encode("blob-content");

    const first = await pipeline.putBlob("application/octet-stream", bytes);
    const second = await pipeline.putBlob("application/octet-stream", bytes);

    expect(first).toBe(second);
    expect((await storage.listBlobs()).length).toBe(1);
  });

  it("rebuilds indexes and blob lookup from stored chunks after pipeline recovery", async () => {
    const storage = new MemoryPipelineStorage();
    const session: SessionMetadata = {
      ...SESSION,
      sid: "S-recovery"
    };
    const initialPipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await initialPipeline.start();
    const shotHash = await initialPipeline.putBlob("image/webp", Uint8Array.from([1, 2, 3, 4]));
    await initialPipeline.ingest(
      createEvent("E-recovery-shot", "screen.screenshot", 100, {
        shotId: shotHash,
        format: "webp",
        size: 4
      })
    );
    await initialPipeline.ingest(
      createEvent("E-recovery-req", "network.request", 120, {
        reqId: "R-recovery",
        url: "https://example.com/api/recovery"
      })
    );
    await initialPipeline.flush();

    const recoveredPipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await recoveredPipeline.start();

    const exported = await recoveredPipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const parsed = await readWebBlackboxArchive(exported.bytes);
    const zip = await JSZip.loadAsync(exported.bytes);
    const blobPaths = Object.keys(zip.files).filter((path) => path.startsWith("blobs/"));

    expect(parsed.events.map((event) => event.id)).toEqual(
      expect.arrayContaining(["E-recovery-shot", "E-recovery-req"])
    );
    expect(parsed.requestIndex.some((entry) => entry.reqId === "R-recovery")).toBe(true);
    expect(blobPaths.some((path) => path.includes(shotHash))).toBe(true);
  });

  it("continues chunk sequencing after pipeline recovery", async () => {
    const storage = new MemoryPipelineStorage();
    const session: SessionMetadata = {
      ...SESSION,
      sid: "S-recovery-seq"
    };
    const initialPipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await initialPipeline.start();
    await initialPipeline.ingest(
      createEvent("E-recovery-seq-1", "network.request", 10, {
        reqId: "R-recovery-seq-1",
        payload: "x".repeat(80)
      })
    );
    await initialPipeline.flush();

    const recoveredPipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await recoveredPipeline.start();
    await recoveredPipeline.ingest(
      createEvent("E-recovery-seq-2", "network.response", 20, {
        reqId: "R-recovery-seq-1",
        payload: "y".repeat(80)
      })
    );
    await recoveredPipeline.flush();

    const chunks = await storage.listChunks(session.sid);

    expect(chunks.map((chunk) => chunk.meta.seq)).toEqual([1, 2]);
    expect(chunks.map((chunk) => chunk.meta.chunkId)).toEqual(["C-000001", "C-000002"]);
  });

  it("exports only blobs referenced by retained events", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    const referenced = await pipeline.putBlob("image/webp", new Uint8Array([1, 2, 3]));
    const orphan = await pipeline.putBlob("application/json", new TextEncoder().encode('{"x":1}'));

    await pipeline.ingest(
      createEvent("E-ref-blob", "screen.screenshot", Date.now(), {
        shotId: referenced,
        format: "webp",
        size: 3
      })
    );

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const zip = await JSZip.loadAsync(exported.bytes);
    const blobPaths = Object.keys(zip.files).filter((path) => path.startsWith("blobs/"));

    expect(blobPaths.some((path) => path.includes(referenced))).toBe(true);
    expect(blobPaths.some((path) => path.includes(orphan))).toBe(false);
  });

  it("exports and reads .webblackbox archive", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-1", "user.click", 10));
    await pipeline.ingest(createEvent("E-2", "network.request", 20));
    await pipeline.ingest(createEvent("E-3", "network.response", 30));

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const parsed = await readWebBlackboxArchive(exported.bytes);
    const zip = await JSZip.loadAsync(exported.bytes);
    const storedIntegrity = JSON.parse(
      await zip.file("integrity/hashes.json")!.async("string")
    ) as typeof exported.integrity;

    expect(parsed.events.length).toBeGreaterThanOrEqual(3);
    expect(parsed.manifest.protocolVersion).toBe(1);
    expect(parsed.integrity).not.toBeNull();
    expect(exported.integrity.files["integrity/hashes.json"]).toBeUndefined();
    expect(storedIntegrity).toEqual(exported.integrity);
  });

  it("reads plain archives without global Web Crypto when Node crypto is available", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-plain-read", "user.click", 10));

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const originalCrypto = (globalThis as unknown as { crypto?: Crypto }).crypto;

    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      writable: true,
      value: undefined
    });

    try {
      const parsed = await readWebBlackboxArchive(exported.bytes);
      expect(parsed.events.map((event) => event.id)).toContain("E-plain-read");
    } finally {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: originalCrypto
      });
    }
  });

  it("rejects archives with integrity mismatches on read", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-integrity-1", "user.click", 10));

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const zip = await JSZip.loadAsync(exported.bytes);
    zip.file(
      "events/C-000001.ndjson",
      JSON.stringify({
        v: 1,
        sid: SESSION.sid,
        tab: 1,
        t: 10,
        mono: 10,
        type: "user.marker",
        id: "E-tampered",
        data: { message: "tampered" }
      })
    );

    const tampered = await zip.generateAsync({ type: "uint8array" });

    await expect(readWebBlackboxArchive(tampered)).rejects.toThrow(/integrity mismatch/i);
  });

  it("rejects archives with undeclared event chunks on read", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-integrity-extra", "user.click", 10));

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const zip = await JSZip.loadAsync(exported.bytes);
    zip.file(
      "events/C-999999.ndjson",
      JSON.stringify({
        v: 1,
        sid: SESSION.sid,
        tab: 1,
        t: 99,
        mono: 99,
        type: "user.marker",
        id: "E-extra",
        data: { message: "extra" }
      })
    );

    const tampered = await zip.generateAsync({ type: "uint8array" });

    await expect(readWebBlackboxArchive(tampered)).rejects.toThrow(
      /integrity manifest does not match archive contents/i
    );
  });

  it("writes provided redaction profile into export manifest", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128,
      redactionProfile: {
        redactHeaders: ["authorization"],
        redactCookieNames: ["session"],
        redactBodyPatterns: ["token"],
        blockedSelectors: ["input[type='password']"],
        hashSensitiveValues: false
      }
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-redaction-1", "user.click", Date.now()));

    const exported = await pipeline.exportBundle();
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.manifest.redactionProfile).toEqual({
      redactHeaders: ["authorization"],
      redactCookieNames: ["session"],
      redactBodyPatterns: ["token"],
      blockedSelectors: ["input[type='password']"],
      hashSensitiveValues: false
    });
  });

  it("protects page titles and includes them in the privacy scan", async () => {
    const title = "Messages for person@example.test";
    const pipeline = new FlightRecorderPipeline({
      session: { ...SESSION, title },
      storage: new MemoryPipelineStorage()
    });
    await pipeline.start();
    const archive = await pipeline.exportBundle({ passphrase: "fixture" });
    const zip = await JSZip.loadAsync(archive.bytes);
    expect(await zip.file("manifest.json")!.async("string")).not.toContain(title);
    const parsed = await readWebBlackboxArchive(archive.bytes, { passphrase: "fixture" });
    expect(parsed.manifest.site.title).toBe(title);
    expect(parsed.privacyManifest?.scanner.findings.some((f) => f.path === "site.title")).toBe(
      true
    );
  });

  it("supports AES-GCM export encryption with passphrase", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-enc-1", "user.click", 100));
    await pipeline.ingest(createEvent("E-enc-2", "network.request", 120));

    const exported = await pipeline.exportBundle({
      ...FULL_EXPORT_OPTIONS,
      passphrase: "secret-passphrase"
    });

    await expect(readWebBlackboxArchive(exported.bytes)).rejects.toThrow(/encrypted/i);

    const parsed = await readWebBlackboxArchive(exported.bytes, {
      passphrase: "secret-passphrase"
    });
    const zip = await JSZip.loadAsync(exported.bytes);
    const rawInvertedIndex = await zip.file("index/inv.json")?.async("uint8array");
    const rawPrivacyManifest = await zip.file("privacy/manifest.json")?.async("uint8array");
    const rawInvertedText = new TextDecoder().decode(rawInvertedIndex ?? new Uint8Array());
    const rawPrivacyText = new TextDecoder().decode(rawPrivacyManifest ?? new Uint8Array());

    expect(parsed.events.length).toBeGreaterThanOrEqual(2);
    expect(parsed.manifest.encryption?.algorithm).toBe("AES-GCM");
    expect(parsed.manifest.encryption?.files["index/time.json"]).toBeDefined();
    expect(parsed.manifest.encryption?.files["index/req.json"]).toBeDefined();
    expect(parsed.manifest.encryption?.files["index/inv.json"]).toBeDefined();
    expect(parsed.manifest.encryption?.files["privacy/manifest.json"]).toBeDefined();
    expect(rawInvertedText).not.toContain("network.request");
    expect(rawInvertedText).not.toContain("E-enc-2");
    expect(rawPrivacyText).not.toContain("local-download");
    expect(parsed.privacyManifest?.scanner.preEncryption).toBe(true);
    expect(parsed.privacyManifest?.encryption.archive).toBe("encrypted");
    expect(parsed.privacyManifest?.transfer).toMatchObject({
      destination: "local-download",
      archiveKeyEnvelope: "passphrase",
      encrypted: true,
      shareEligible: true
    });
    expect(
      Object.keys(parsed.manifest.encryption?.files ?? {}).some((path) =>
        path.startsWith("events/")
      )
    ).toBe(true);
  });

  it("supports optional at-rest encryption for chunk/blob cache payloads", async () => {
    const baseStorage = new MemoryPipelineStorage();
    const key = await derivePipelineStorageKey("cache-passphrase", {
      salt: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    });
    const storage = new EncryptedPipelineStorage(baseStorage, {
      key: key.key
    });
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    const screenshotHash = await pipeline.putBlob("image/webp", Uint8Array.from([1, 2, 3, 4]));
    await pipeline.ingest(
      createEvent("E-atrest-1", "screen.screenshot", 100, {
        shotId: screenshotHash,
        format: "webp",
        size: 4
      })
    );
    await pipeline.ingest(createEvent("E-atrest-2", "network.request", 120));
    await pipeline.flush();

    const rawChunks = await baseStorage.listChunks(SESSION.sid);
    expect(rawChunks.length).toBeGreaterThan(0);
    const rawChunkText = new TextDecoder().decode(rawChunks[0]?.bytes ?? new Uint8Array());
    expect(rawChunkText).not.toContain("E-atrest-1");

    const rawBlob = await baseStorage.getBlob(screenshotHash);
    expect(rawBlob).toBeDefined();
    expect(Array.from(rawBlob?.bytes ?? [])).not.toEqual([1, 2, 3, 4]);

    const exported = await pipeline.exportBundle(FULL_EXPORT_OPTIONS);
    const parsed = await readWebBlackboxArchive(exported.bytes);
    expect(parsed.events.map((event) => event.id)).toEqual(
      expect.arrayContaining(["E-atrest-1", "E-atrest-2"])
    );
  });

  it("supports export filtering by screenshot and recent time window", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();

    const shotHash = await pipeline.putBlob("image/webp", new Uint8Array([1, 2, 3, 4]));
    const now = Date.now();
    const old = now - 50 * 60 * 1000;
    const recent = now - 5 * 60 * 1000;

    await pipeline.ingest(createEvent("E-old", "user.click", old));
    await pipeline.ingest(
      createEvent("E-shot", "screen.screenshot", recent, {
        shotId: shotHash,
        format: "webp",
        size: 4
      })
    );
    await pipeline.ingest(createEvent("E-new", "user.marker", now, { message: "m" }));

    const exported = await pipeline.exportBundle({
      includeScreenshots: false,
      recentWindowMs: 20 * 60 * 1000,
      maxArchiveBytes: 100 * 1024 * 1024
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.events.some((event) => event.type === "screen.screenshot")).toBe(false);
    expect(parsed.events.some((event) => event.t < now - 20 * 60 * 1000)).toBe(false);
  });

  it("supports independent export filtering for screen recordings", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();

    const chunkHash = await pipeline.putBlob("video/webm", new Uint8Array([9, 8, 7, 6]));
    const now = Date.now();

    await pipeline.ingest(createEvent("E-before", "user.click", now - 2));
    await pipeline.ingest(
      createEvent("E-video-start", "screen.recording.start", now - 1, {
        recordingId: "VR-1",
        source: "tab",
        mime: "video/webm"
      })
    );
    await pipeline.ingest(
      createEvent("E-video-chunk", "screen.recording.chunk", now, {
        recordingId: "VR-1",
        chunkId: chunkHash,
        index: 0,
        mime: "video/webm",
        size: 4
      })
    );
    await pipeline.ingest(
      createEvent("E-video-end", "screen.recording.end", now + 1, {
        recordingId: "VR-1",
        chunks: [chunkHash],
        chunkCount: 1,
        size: 4,
        durationMs: 1000
      })
    );

    const withoutVideo = await pipeline.exportBundle({
      includeScreenshots: true,
      includeScreenRecordings: false,
      recentWindowMs: null,
      maxArchiveBytes: null
    });
    const parsedWithoutVideo = await readWebBlackboxArchive(withoutVideo.bytes);

    expect(parsedWithoutVideo.events.map((event) => event.id)).toEqual(["E-before"]);

    const withVideo = await pipeline.exportBundle({
      includeScreenshots: true,
      includeScreenRecordings: true,
      recentWindowMs: null,
      maxArchiveBytes: null
    });
    const zip = await JSZip.loadAsync(withVideo.bytes);
    const parsedWithVideo = await readWebBlackboxArchive(withVideo.bytes);

    expect(parsedWithVideo.events.some((event) => event.type === "screen.recording.chunk")).toBe(
      true
    );
    expect(zip.file(`blobs/sha256-${chunkHash}.webm`)).toBeTruthy();
  });

  it("keeps recordings whole across time boundaries and never reimports excluded media through another event", async () => {
    const storage = new MemoryPipelineStorage();
    const endedAt = Date.now();
    const session = { ...SESSION, startedAt: endedAt - 70_000, endedAt };
    const pipeline = new FlightRecorderPipeline({ session, storage, maxChunkBytes: 1 });
    await pipeline.start();
    const first = await pipeline.putBlob("video/webm", Uint8Array.of(1));
    const second = await pipeline.putBlob("video/webm", Uint8Array.of(2));
    const recordingId = "video";
    await pipeline.ingestBatch([
      createEvent("start", "screen.recording.start", session.startedAt, { recordingId }),
      createEvent("early", "screen.recording.chunk", endedAt - 65_000, {
        recordingId,
        index: 0,
        chunkId: first
      }),
      createEvent("late", "screen.recording.chunk", endedAt - 1_000, {
        recordingId,
        index: 1,
        chunkId: second
      }),
      createEvent("end", "screen.recording.end", endedAt, { recordingId, chunks: [first, second] }),
      createEvent("other", "user.marker", endedAt, { message: first })
    ]);
    const options = { includeScreenRecordings: true, recentWindowMs: 60_000 };
    await expect(pipeline.exportBundle(options)).rejects.toThrow(/exclude the recording/i);
    const without = await pipeline.exportBundle({ ...options, includeScreenRecordings: false });
    const filtered = await readWebBlackboxArchive(without.bytes);
    expect(filtered.events.map(({ id }) => id)).toEqual(["other"]);
    expect(filtered.manifest.stats.blobCount).toBe(0);
    expect(Object.keys(filtered.integrity!.files).some((path) => path.includes(first))).toBe(false);
    const withVideo = await pipeline.exportBundle({ ...options, recentWindowMs: 70_000 });
    expect((await readWebBlackboxArchive(withVideo.bytes)).manifest.stats).toMatchObject({
      eventCount: 5,
      blobCount: 2
    });
  });

  it("does not allow an orphan recording end to import unknown slices", async () => {
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage: new MemoryPipelineStorage()
    });
    await pipeline.start();
    const hash = await pipeline.putBlob("video/webm", Uint8Array.of(1));
    await pipeline.ingest(
      createEvent("end", "screen.recording.end", Date.now(), {
        recordingId: "orphan",
        chunks: [hash]
      })
    );
    await expect(pipeline.exportBundle({ includeScreenRecordings: true })).rejects.toThrow(
      /exclude the recording/i
    );
  });

  it("anchors recent-window exports to the latest session activity", async () => {
    const storage = new MemoryPipelineStorage();
    const sessionEnd = Date.now() - 2 * 60 * 60 * 1000;
    const session: SessionMetadata = {
      ...SESSION,
      sid: "S-export-anchor",
      startedAt: sessionEnd - 60 * 60 * 1000,
      endedAt: sessionEnd
    };
    const pipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-anchor-old", "user.click", sessionEnd - 50 * 60 * 1000));
    await pipeline.ingest(
      createEvent("E-anchor-recent", "user.marker", sessionEnd - 5 * 60 * 1000)
    );

    const exported = await pipeline.exportBundle({
      includeScreenshots: true,
      recentWindowMs: 20 * 60 * 1000
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.events.map((event) => event.id)).toEqual(["E-anchor-recent"]);
  });

  it("uses a stop persisted by another context for delayed and repeated exports", async () => {
    const storage = new MemoryPipelineStorage();
    const endedAt = Date.now() - 120_000;
    const session = { ...SESSION, startedAt: endedAt - 90_000 };
    const pipeline = new FlightRecorderPipeline({ session: { ...session }, storage });
    await pipeline.start();
    await pipeline.ingest(createEvent("before", "user.click", endedAt - 60_001));
    await pipeline.ingest(createEvent("inside", "user.click", endedAt - 60_000));
    await pipeline.flush();
    await storage.putSession({ ...session, endedAt });

    const assertWindow = async (source: FlightRecorderPipeline) => {
      const result = await source.exportBundle({ recentWindowMs: 60_000 });
      const archive = await readWebBlackboxArchive(result.bytes);
      expect(archive.events.map((event) => event.id)).toEqual(["inside"]);
    };
    await assertWindow(pipeline);
    await assertWindow(pipeline);
    const restored = new FlightRecorderPipeline({ session: { ...session, endedAt }, storage });
    await restored.start();
    await assertWindow(restored);
  });

  it("anchors active recent-window exports to export time", async () => {
    const storage = new MemoryPipelineStorage();
    const now = Date.now();
    const session: SessionMetadata = {
      ...SESSION,
      sid: "S-export-live-anchor",
      startedAt: now - 60 * 60 * 1000
    };
    const pipeline = new FlightRecorderPipeline({
      session,
      storage,
      maxChunkBytes: 128
    });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-live-old", "user.click", now - 50 * 60 * 1000));

    const exported = await pipeline.exportBundle({
      includeScreenshots: true,
      recentWindowMs: 20 * 60 * 1000
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.events).toEqual([]);
  });

  it("rejects an oversized last event and leaves its media available for a retry", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({ session: SESSION, storage, maxChunkBytes: 1 });
    await pipeline.start();
    const hash = await pipeline.putBlob(
      "video/webm",
      new TextEncoder().encode(createNoisyPayload(180_000, 2))
    );
    const now = Date.now();
    await pipeline.ingest(
      createEvent("start", "screen.recording.start", now, { recordingId: "v" })
    );
    await pipeline.ingest(
      createEvent("chunk", "screen.recording.chunk", now + 1, {
        recordingId: "v",
        index: 0,
        chunkId: hash
      })
    );
    await pipeline.ingest(
      createEvent("end", "screen.recording.end", now + 2, {
        recordingId: "v",
        chunks: [hash],
        chunkCount: 1
      })
    );
    const options = { ...FULL_EXPORT_OPTIONS, passphrase: "test", maxArchiveBytes: 64 * 1024 };
    await expect(pipeline.exportBundle(options)).rejects.toThrow(/increase the archive size/i);
    expect(await readStoredEventIds(storage, SESSION.sid)).toEqual(["start", "chunk", "end"]);
    expect(await storage.getBlob(hash)).toBeDefined();
    const retry = await pipeline.exportBundle({ ...options, maxArchiveBytes: 256 * 1024 });
    const parsed = await readWebBlackboxArchive(retry.bytes, { passphrase: "test" });
    expect(parsed.manifest.stats).toMatchObject({ eventCount: 3, blobCount: 1 });
    expect(retry.sizeTrimmed).toBeUndefined();
  });

  it("never exceeds the byte limit even for an empty session", async () => {
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage: new MemoryPipelineStorage()
    });
    await pipeline.start();
    await expect(pipeline.exportBundle({ maxArchiveBytes: 1 })).rejects.toThrow(
      /increase the archive size/i
    );
  });

  it("limits exported archive size to recent suffix of chunks", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 512
    });

    await pipeline.start();
    const base = Date.now() - 3 * 60 * 1000;

    for (let index = 0; index < 60; index += 1) {
      await pipeline.ingest(
        createEvent(`E-size-${index}`, "sys.notice", base + index * 1000, {
          index,
          payload: createNoisyPayload(4096, index)
        })
      );
    }

    const exported = await pipeline.exportBundle({
      maxArchiveBytes: 150 * 1024,
      recentWindowMs: 60 * 60 * 1000,
      includeScreenshots: true
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(exported.bytes.byteLength).toBeLessThanOrEqual(150 * 1024);
    expect(parsed.events.length).toBeGreaterThan(0);
    expect(parsed.events.length).toBeLessThan(60);
    expect(exported.sizeTrimmed).toEqual({
      eventCount: parsed.events.length,
      tStart: parsed.events[0]?.t,
      tEnd: parsed.events.at(-1)?.t
    });
  });

  it("purges session-scoped chunks/indexes/integrity and blob refs on close", async () => {
    const storage = new MemoryPipelineStorage();
    const sessionA: SessionMetadata = {
      ...SESSION,
      sid: "S-purge-a"
    };
    const sessionB: SessionMetadata = {
      ...SESSION,
      sid: "S-purge-b"
    };
    const pipelineA = new FlightRecorderPipeline({
      session: sessionA,
      storage,
      maxChunkBytes: 128
    });
    const pipelineB = new FlightRecorderPipeline({
      session: sessionB,
      storage,
      maxChunkBytes: 128
    });

    await pipelineA.start();
    await pipelineB.start();

    const sharedBytes = new TextEncoder().encode("shared-blob");
    await pipelineA.putBlob("text/plain", sharedBytes);
    await pipelineB.putBlob("text/plain", sharedBytes);

    await pipelineA.ingest(createEvent("E-pa-1", "user.click", 1));
    await pipelineA.flush();
    await pipelineA.finalizeIndexes();
    await pipelineB.ingest(createEvent("E-pb-1", "user.click", 2));
    await pipelineB.flush();
    await pipelineB.finalizeIndexes();

    await pipelineA.close({ purge: true });

    expect(await storage.getSession(sessionA.sid)).toBeUndefined();
    expect(await storage.listChunks(sessionA.sid)).toHaveLength(0);
    expect(await storage.getIntegrity(sessionA.sid)).toBeUndefined();
    expect(await storage.getIndexes(sessionA.sid)).toEqual({
      time: [],
      request: [],
      inverted: []
    });
    expect(await storage.getSession(sessionB.sid)).toBeDefined();
    expect((await storage.listBlobs()).length).toBe(1);

    await pipelineB.close({ purge: true });
    expect((await storage.listBlobs()).length).toBe(0);
  });

  it("does not duplicate or drop events when ingest calls interleave", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 600,
      chunkCodec: "none"
    });
    await pipeline.start();

    const batch = (offset: number) =>
      [1, 2, 3, 4].map((index) =>
        createEvent(`E-${offset + index}`, "console.entry", offset + index)
      );

    await Promise.all([pipeline.ingestBatch(batch(0)), pipeline.ingestBatch(batch(10))]);
    await pipeline.flush();

    const stored = await readStoredEventIds(storage, SESSION.sid);

    expect(stored).toHaveLength(8);
    expect(new Set(stored).size).toBe(8);
  });

  it("indexes the full extent of events received out of time order", async () => {
    const pipeline = new FlightRecorderPipeline({
      storage: new MemoryPipelineStorage(),
      session: SESSION
    });
    await pipeline.start();
    await pipeline.ingestBatch([100, 175, 120].map((t) => createEvent("E-" + t, "user.click", t)));
    expect((await pipeline.finalizeIndexes()).time[0]).toMatchObject({
      tStart: 100,
      tEnd: 175,
      monoStart: 100,
      monoEnd: 175
    });
  });

  it("resumes a durable batch after a partial write or an undelivered acknowledgement", async () => {
    const storage = new MemoryPipelineStorage();
    const options = { session: SESSION, storage, maxChunkBytes: 1 };
    const first = new FlightRecorderPipeline(options);
    await first.start();
    const put = storage.putChunk.bind(storage);
    vi.spyOn(storage, "putChunk")
      .mockImplementationOnce(put)
      .mockRejectedValueOnce(new Error("disk busy"));
    const events = [1, 2, 3].map((i) => createEvent("E-" + i, "user.click", i));
    await expect(first.ingestBatch(events, { durable: true })).rejects.toThrow("disk busy");
    await first.ingestBatch(events, { durable: true });
    const restored = new FlightRecorderPipeline(options);
    await restored.start();
    await restored.ingestBatch(events, { durable: true });
    expect(await readStoredEventIds(storage, SESSION.sid)).toEqual(["E-1", "E-2", "E-3"]);
  });

  it("retries the same finalized chunk after a storage write fails", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({ storage, session: SESSION });
    await pipeline.start();
    await pipeline.ingestBatch([1, 2, 3].map((i) => createEvent("E-" + i, "user.click", i)));
    vi.spyOn(storage, "putChunk").mockRejectedValueOnce(new Error("temporary write failure"));
    await expect(pipeline.flush()).rejects.toThrow("temporary write failure");
    await Promise.all([pipeline.flush(), pipeline.flush()]);
    expect(await readStoredEventIds(storage, SESSION.sid)).toEqual(["E-1", "E-2", "E-3"]);
  });

  it("does not duplicate events when a flush races an in-flight ingest", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({
      session: SESSION,
      storage,
      maxChunkBytes: 600,
      chunkCodec: "none"
    });
    await pipeline.start();

    const events = [1, 2, 3, 4].map((index) => createEvent(`E-${index}`, "console.entry", index));

    await Promise.all([pipeline.ingestBatch(events), pipeline.flush()]);
    await pipeline.flush();

    const stored = await readStoredEventIds(storage, SESSION.sid);

    expect(stored).toHaveLength(4);
    expect(new Set(stored).size).toBe(4);
  });

  it("encrypts the integrity manifest of encrypted archives", async () => {
    const bytes = await exportEncryptedFixture("secret-passphrase");
    const zip = await JSZip.loadAsync(bytes);
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as {
      encryption: { files: Record<string, unknown> };
    };
    const rawIntegrity = await zip.file("integrity/hashes.json")!.async("string");

    expect(manifest.encryption.files["integrity/hashes.json"]).toBeDefined();
    expect(() => JSON.parse(rawIntegrity)).toThrow();

    const parsed = await readWebBlackboxArchive(bytes, { passphrase: "secret-passphrase" });
    expect(parsed.integrity?.files["manifest.json"]).toBe(parsed.integrity?.manifestSha256);
  });

  it("rejects encrypted archives whose hash list was downgraded to plaintext", async () => {
    const zip = await JSZip.loadAsync(await exportEncryptedFixture("secret-passphrase"));
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as {
      encryption: { files: Record<string, unknown> };
      tampered?: boolean;
    };

    delete manifest.encryption.files["integrity/hashes.json"];
    manifest.tampered = true;
    zip.file("manifest.json", JSON.stringify(manifest));

    const forged = await rewritePlaintextIntegrity(zip);

    await expect(
      readWebBlackboxArchive(forged, { passphrase: "secret-passphrase" })
    ).rejects.toThrow(/integrity\/hashes\.json unencrypted/);
  });

  it("rejects encrypted archives that carry unencrypted session content", async () => {
    const zip = await JSZip.loadAsync(await exportEncryptedFixture("secret-passphrase"));

    zip.file("events/C-injected.ndjson", "{}");

    const forged = await zip.generateAsync({ type: "uint8array" });

    await expect(
      readWebBlackboxArchive(forged, { passphrase: "secret-passphrase" })
    ).rejects.toThrow("unencrypted content at events/C-injected.ndjson");
  });

  it("caps the export size target at the readers' decompression budget", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({ session: SESSION, storage });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-cap-1", "user.click", Date.now()));

    const exported = await pipeline.exportBundle({
      ...FULL_EXPORT_OPTIONS,
      maxArchiveBytes: 4 * 1024 * 1024 * 1024
    });
    const parsed = await readWebBlackboxArchive(exported.bytes);

    expect(parsed.privacyManifest?.transfer?.maxArchiveBytes).toBe(
      DEFAULT_ARCHIVE_DECOMPRESSION_LIMITS.maxTotalBytes
    );
  });

  it("refuses to write an archive that readers would refuse to open", async () => {
    const storage = new MemoryPipelineStorage();
    const pipeline = new FlightRecorderPipeline({ session: SESSION, storage });

    await pipeline.start();
    await pipeline.ingest(createEvent("E-big-1", "user.click", 100));

    const parsed = await readWebBlackboxArchive(
      (await pipeline.exportBundle(FULL_EXPORT_OPTIONS)).bytes
    );
    const write = createWebBlackboxArchive(
      {
        manifest: parsed.manifest,
        chunks: await storage.listChunks(SESSION.sid),
        blobs: [],
        timeIndex: parsed.timeIndex,
        requestIndex: parsed.requestIndex,
        invertedIndex: parsed.invertedIndex,
        privacyManifest: parsed.privacyManifest!
      },
      { limits: { maxTotalBytes: 64 } }
    );

    await expect(write).rejects.toBeInstanceOf(ArchiveDecompressionLimitError);
    await expect(write).rejects.toThrow(/export a shorter time window or set maxArchiveBytes/);
  });
});
