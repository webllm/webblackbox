import type {
  CapturePolicy,
  ExportManifest,
  HashesManifest,
  InvertedIndexEntry,
  PrivacyManifest,
  RedactionProfile,
  RequestIndexEntry,
  SessionMetadata,
  WebBlackboxEvent
} from "@webblackbox/protocol";

import {
  CHUNK_CODECS,
  DEFAULT_ARCHIVE_DECOMPRESSION_LIMITS,
  DEFAULT_EXPORT_POLICY,
  eventTimeBounds,
  sanitizeUrlForPrivacy
} from "@webblackbox/protocol";

import { decodeChunkEvents, encodeChunkEvents } from "./codec.js";
import { EventChunker, type FinalizedChunk } from "./chunker.js";
import { createWebBlackboxArchive } from "./exporter.js";
import { sha256Hex } from "./hash.js";
import { EventIndexer } from "./indexer.js";
import { assertPrivacyScannerPassed, buildPrivacyManifest } from "./privacy.js";
import type { PipelineStorage, StoredBlob, StoredChunk } from "./storage.js";

export type FlightRecorderPipelineOptions = {
  session: SessionMetadata;
  storage: PipelineStorage;
  maxChunkBytes?: number;
  chunkCodec?: (typeof CHUNK_CODECS)[number];
  redactionProfile?: RedactionProfile;
  capturePolicy?: CapturePolicy;
  trustedPlaintextExemptionEvidenceRefs?: readonly string[];
};

export type ExportResult = {
  fileName: string;
  bytes: Uint8Array;
  integrity: HashesManifest;
  privacyManifest: PrivacyManifest;
  /** Actual range retained when the byte limit removed events from the requested selection. */
  sizeTrimmed?: { eventCount: number; tStart: number; tEnd: number };
};

export type ExportBundleOptions = {
  passphrase?: string;
  includeScreenshots?: boolean;
  includeScreenRecordings?: boolean;
  maxArchiveBytes?: number | null;
  recentWindowMs?: number | null;
  strictPrivacyScanner?: boolean;
  allowPlaintextLocalExport?: boolean;
};

type PreparedExportChunk = {
  chunk: StoredChunk;
  events: WebBlackboxEvent[];
  blobHashes: string[];
};

type ExportIndexes = {
  time: ReturnType<EventIndexer["snapshot"]>["time"];
  request: RequestIndexEntry[];
  inverted: InvertedIndexEntry[];
};

type ResolvedExportPolicy = {
  includeScreenshots: boolean;
  includeScreenRecordings: boolean;
  maxArchiveBytes: number | null;
  recentWindowMs: number | null;
  cutoffTimestamp: number;
  strictPrivacyScanner: boolean;
};

type PreparedArchive = Awaited<ReturnType<typeof createWebBlackboxArchive>> & {
  privacyManifest: PrivacyManifest;
};

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const SCREENSHOT_EVENT_TYPE: WebBlackboxEvent["type"] = "screen.screenshot";
const SCREEN_RECORDING_EVENT_PREFIX = "screen.recording.";
const EXPORT_OVERHEAD_RESERVE_BYTES = 2 * 1024 * 1024;
const LOW_RISK_OVERRIDE_BLOCKED_CATEGORIES = new Set([
  "dom",
  "screenshots",
  "screenRecordings",
  "console",
  "network",
  "storage"
]);
const LOCAL_DEBUG_EVIDENCE_PATTERN = /^local-attestation:[A-Za-z0-9][A-Za-z0-9._:-]{7,}$/;
const SYNTHETIC_EVIDENCE_PATTERN = /^(?:synthetic-fixture|ci-run):[A-Za-z0-9][A-Za-z0-9._:-]{7,}$/;

export class FlightRecorderPipeline {
  private readonly chunker: EventChunker;
  private writes: Promise<void> = Promise.resolve();
  private unwrittenChunk?: StoredChunk;
  private lastCommittedEventId?: string;
  private readonly chunkCodec: (typeof CHUNK_CODECS)[number];

  public constructor(private readonly options: FlightRecorderPipelineOptions) {
    const codec = resolveChunkCodec(options.chunkCodec);
    const maxChunkBytes = options.maxChunkBytes ?? 512 * 1024;
    this.chunkCodec = codec;
    this.chunker = new EventChunker(maxChunkBytes, codec);
  }

  public async start(): Promise<void> {
    const lastChunk = await this.options.storage.getLatestChunkMeta(this.options.session.sid);
    this.lastCommittedEventId = lastChunk?.lastEventId;
    this.chunker.restoreSequence(lastChunk?.seq ?? 0);
    await this.options.storage.putSession(this.options.session);
  }

  public ingest(event: WebBlackboxEvent): Promise<void> {
    return this.ingestBatch([event]);
  }

  public async ingestBatch(
    events: WebBlackboxEvent[],
    options: { durable?: boolean } = {}
  ): Promise<void> {
    for (const event of events) assertPrivacyClassifiedEvent(event);
    await this.enqueueWrite(async () => {
      // A sender may retry the same batch after the write committed but its reply was lost.
      if (options.durable) await this.storeFinalizedChunk(await this.chunker.flush());
      const resume =
        options.durable && this.lastCommittedEventId
          ? events.findIndex((event) => event.id === this.lastCommittedEventId) + 1
          : 0;
      for (let position = resume; position < events.length; position++) {
        await this.storeFinalizedChunk(await this.chunker.append(events[position]!));
      }
      if (options.durable) await this.storeFinalizedChunk(await this.chunker.flush());
    });
  }

  public flush(): Promise<void> {
    return this.enqueueWrite(async () => {
      await this.storeFinalizedChunk(await this.chunker.flush());
    });
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writes.then(async () => {
      if (this.unwrittenChunk) {
        await this.writePendingChunk(this.unwrittenChunk);
      }
      await task();
    });
    this.writes = next.catch(() => undefined);
    return next;
  }

  private async storeFinalizedChunk(chunk: FinalizedChunk | null): Promise<void> {
    if (!chunk) return;
    this.unwrittenChunk = { sid: this.options.session.sid, meta: chunk.meta, bytes: chunk.bytes };
    await this.writePendingChunk(this.unwrittenChunk);
  }

  private async writePendingChunk(chunk: StoredChunk): Promise<void> {
    await this.options.storage.putChunk(chunk);
    this.lastCommittedEventId = chunk.meta.lastEventId;
    this.unwrittenChunk = undefined;
  }

  public async close(options: { purge?: boolean } = {}): Promise<void> {
    await this.flush();

    if (options.purge) {
      await this.options.storage.deleteSession(this.options.session.sid);
    }
  }

  public async putBlob(mime: string, bytes: Uint8Array): Promise<string> {
    const hash = await sha256Hex(bytes);
    const blob: StoredBlob = {
      hash,
      mime,
      size: bytes.byteLength,
      bytes,
      createdAt: Date.now(),
      refCount: 1
    };

    await this.options.storage.putBlob(blob, this.options.session.sid);
    return hash;
  }

  public async finalizeIndexes(): Promise<{
    time: ReturnType<EventIndexer["snapshot"]>["time"];
    request: RequestIndexEntry[];
    inverted: InvertedIndexEntry[];
  }> {
    await this.flush();
    const chunks = await this.options.storage.listChunks(this.options.session.sid);
    const snapshot = await this.buildIndexesFromChunks(chunks);
    await this.options.storage.putIndexes(this.options.session.sid, snapshot);
    return snapshot;
  }

  public async exportBundle(options: ExportBundleOptions = {}): Promise<ExportResult> {
    this.assertExportEncryptionPolicy(options);
    await this.flush();
    const rawChunks = await this.options.storage.listChunks(this.options.session.sid);
    for (const chunk of rawChunks) {
      if (!chunk.meta.bounds) {
        chunk.meta = {
          ...chunk.meta,
          ...eventTimeBounds(await decodeChunkEvents(chunk.bytes, chunk.meta.codec))
        };
      }
    }
    // The extension worker persists the stop time independently of the long-lived
    // offscreen pipeline. An export retry must use the same window after restart.
    const session = this.options.session;
    const endedAt =
      session.endedAt ??
      (options.recentWindowMs !== null
        ? (await this.options.storage.getSession(session.sid))?.endedAt
        : undefined);
    const exportPolicy = resolveExportPolicy(options, {
      latestEventTimestamp: rawChunks.reduce(
        (latest, chunk) => Math.max(latest, chunk.meta.tEnd),
        -Infinity
      ),
      sessionStartedAt: session.startedAt,
      sessionEndedAt: endedAt
    });
    const hasCustomSelection =
      !exportPolicy.includeScreenshots ||
      !exportPolicy.includeScreenRecordings ||
      exportPolicy.maxArchiveBytes !== null ||
      exportPolicy.recentWindowMs !== null;

    if (!hasCustomSelection) {
      const indexes = await this.buildIndexesFromChunks(rawChunks);
      await this.options.storage.putIndexes(this.options.session.sid, indexes);
      const chunks = rawChunks;
      const blobs = await this.listReferencedSessionBlobsFromChunks(chunks);
      const manifest = this.buildManifest(chunks, blobs.length);
      const events = await this.decodeEventsFromChunks(chunks);
      const encrypted = typeof options.passphrase === "string" && options.passphrase.length > 0;
      const privacyManifest = await buildPrivacyManifest({
        siteTitle: this.options.session.title,
        events,
        blobs,
        capturePolicy: this.options.capturePolicy,
        encrypted,
        transfer: buildExportTransferPolicy({
          capturePolicy: this.options.capturePolicy,
          encrypted,
          includeScreenshots: exportPolicy.includeScreenshots,
          includeScreenRecordings: exportPolicy.includeScreenRecordings,
          maxArchiveBytes: exportPolicy.maxArchiveBytes,
          recentWindowMs: exportPolicy.recentWindowMs
        })
      });
      if (options.strictPrivacyScanner === true) {
        assertPrivacyScannerPassed(privacyManifest.scanner);
      }

      assertLowRiskOverrideAllowed(privacyManifest, this.options.capturePolicy);

      const { bytes, integrity } = await createWebBlackboxArchive(
        {
          manifest,
          chunks,
          blobs,
          timeIndex: indexes.time,
          requestIndex: indexes.request,
          invertedIndex: indexes.inverted,
          privacyManifest
        },
        {
          passphrase: options.passphrase
        }
      );

      await this.options.storage.putIntegrity(this.options.session.sid, integrity);

      return {
        fileName: `${this.options.session.sid}.webblackbox`,
        bytes,
        integrity,
        privacyManifest
      };
    }

    const { prepared, excludedMedia } = await this.prepareExportChunks(rawChunks, exportPolicy);
    const blobsByHash = new Map<string, StoredBlob>();
    for (const hash of new Set(prepared.flatMap((chunk) => chunk.blobHashes))) {
      // A hash repeated in another payload must not bring excluded media back.
      if (excludedMedia.has(hash)) continue;
      const blob = await this.options.storage.getBlob(hash);
      if (blob) blobsByHash.set(hash, blob);
    }
    let selected = this.selectChunksBySize(prepared, blobsByHash, exportPolicy.maxArchiveBytes);
    let archive = await this.createArchiveForSelection(
      selected,
      blobsByHash,
      exportPolicy,
      options.passphrase
    );

    if (
      exportPolicy.maxArchiveBytes !== null &&
      archive.bytes.byteLength > exportPolicy.maxArchiveBytes
    ) {
      const fitted = await this.fitSelectionToArchiveLimit(
        selected,
        blobsByHash,
        exportPolicy,
        exportPolicy.maxArchiveBytes,
        options.passphrase
      );

      selected = fitted.selected;
      archive = fitted.archive;
    }

    const { bytes, integrity, privacyManifest } = archive;
    let sizeTrimmed: ExportResult["sizeTrimmed"];
    if (selected.length < prepared.length || selected[0] !== prepared[0]) {
      const { tStart, tEnd } = eventTimeBounds(selected.flatMap(({ events }) => events));
      sizeTrimmed = { eventCount: privacyManifest.totals.events, tStart, tEnd };
    }

    await this.options.storage.putIntegrity(this.options.session.sid, integrity);

    return {
      fileName: `${this.options.session.sid}.webblackbox`,
      bytes,
      integrity,
      privacyManifest,
      sizeTrimmed
    };
  }

  private assertExportEncryptionPolicy(options: ExportBundleOptions): void {
    const policy = this.options.capturePolicy;

    if (!policy) {
      return;
    }

    const hasPassphrase = typeof options.passphrase === "string" && options.passphrase.length > 0;

    if (!hasPassphrase && options.allowPlaintextLocalExport === true) {
      return;
    }

    if (policy.encryption.archive === "required" && !hasPassphrase) {
      throw new Error("Export encryption is required by the active capture policy.");
    }

    if (
      !hasPassphrase &&
      (policy.encryption.archive === "synthetic-local-debug-exempt" ||
        policy.encryption.archive === "explicit-low-risk-override")
    ) {
      assertTrustedPlaintextExemptionEvidence(
        policy,
        this.options.trustedPlaintextExemptionEvidenceRefs
      );
    }

    if (
      policy.captureContext === "real-user" &&
      policy.encryption.archive !== "synthetic-local-debug-exempt" &&
      !hasPassphrase
    ) {
      throw new Error("Real-user archives must be encrypted before export or share.");
    }
  }

  private async listReferencedSessionBlobsFromChunks(chunks: StoredChunk[]): Promise<StoredBlob[]> {
    const referencedHashes = new Set<string>();

    for (const chunk of chunks) {
      const events = await decodeChunkEvents(chunk.bytes, chunk.meta.codec);
      const hashes = collectBlobHashesFromEvents(events);

      for (const hash of hashes) {
        referencedHashes.add(hash);
      }
    }

    const referenced: StoredBlob[] = [];

    for (const hash of [...referencedHashes].sort()) {
      const blob = await this.options.storage.getBlob(hash);

      if (blob) {
        referenced.push(blob);
      }
    }

    return referenced;
  }

  private async prepareExportChunks(
    chunks: StoredChunk[],
    exportPolicy: ResolvedExportPolicy
  ): Promise<{ prepared: PreparedExportChunk[]; excludedMedia: Set<string> }> {
    const output: PreparedExportChunk[] = [];
    const excludedMedia = new Set<string>();
    const starts = new Set<string>();
    const partial = new Set<string>();
    const included = new Set<string>();
    const includedMedia = new Set<string>();
    const referenced = new Set<string>();

    for (const chunk of chunks) {
      const decoded = await decodeChunkEvents(chunk.bytes, chunk.meta.codec);
      const filtered = decoded.filter((event) => {
        const keep = shouldIncludeEvent(event, exportPolicy);
        if (!isScreenRecordingEvent(event) || event.type === "screen.recording.error") return keep;

        const data = event.data as { recordingId?: string; chunkId?: string; chunks?: string[] };
        const id = data?.recordingId ?? "";
        if (!keep) {
          partial.add(id);
          collectBlobHashesFromUnknown(data, excludedMedia);
        } else if (event.type === "screen.recording.start") {
          if (id) starts.add(id);
        } else {
          included.add(id);
          if (data?.chunkId) includedMedia.add(data.chunkId);
          for (const hash of data?.chunks ?? []) referenced.add(hash);
        }
        return keep;
      });

      if (filtered.length === 0) {
        continue;
      }

      if (filtered.length === decoded.length) {
        output.push({
          chunk,
          events: filtered,
          blobHashes: collectBlobHashesFromEvents(filtered)
        });
        continue;
      }

      output.push(await this.reencodeChunk(chunk, filtered));
    }

    // MediaRecorder emits a single WebM stream. The end event names every
    // slice, and a slice on its own need not contain a header or keyframe.
    if (
      exportPolicy.recentWindowMs !== null &&
      ([...included].some((id) => !starts.has(id) || partial.has(id)) ||
        [...referenced].some((hash) => !includedMedia.has(hash)))
    ) {
      throw new Error(
        "The time window cuts through a screen recording. Exclude the recording or increase the time window and retry."
      );
    }
    for (const hash of includedMedia) excludedMedia.delete(hash);
    return { prepared: output, excludedMedia };
  }

  private async reencodeChunk(
    chunk: StoredChunk,
    events: WebBlackboxEvent[]
  ): Promise<PreparedExportChunk> {
    const { bytes, codec } = await encodeChunkEvents(events, chunk.meta.codec);
    return {
      chunk: {
        sid: chunk.sid,
        meta: {
          ...chunk.meta,
          ...eventTimeBounds(events),
          lastEventId: events.at(-1)?.id,
          eventCount: events.length,
          byteLength: bytes.byteLength,
          codec,
          sha256: await sha256Hex(bytes)
        },
        bytes
      },
      events,
      blobHashes: collectBlobHashesFromEvents(events)
    };
  }

  private selectChunksBySize(
    chunks: PreparedExportChunk[],
    blobsByHash: Map<string, StoredBlob>,
    maxArchiveBytes: number | null
  ): PreparedExportChunk[] {
    if (maxArchiveBytes === null || chunks.length === 0) {
      return chunks;
    }

    const reserve = Math.min(EXPORT_OVERHEAD_RESERVE_BYTES, Math.floor(maxArchiveBytes * 0.1));
    const budget = Math.max(0, maxArchiveBytes - reserve);
    const selected: PreparedExportChunk[] = [];
    const selectedBlobHashes = new Set<string>();
    let totalBytes = 0;

    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const candidate = chunks[index];

      if (!candidate) {
        continue;
      }

      let additionalBlobBytes = 0;

      for (const hash of candidate.blobHashes) {
        if (selectedBlobHashes.has(hash)) {
          continue;
        }

        additionalBlobBytes += blobsByHash.get(hash)?.bytes.byteLength ?? 0;
      }

      const candidateBytes = candidate.chunk.bytes.byteLength + additionalBlobBytes;
      const nextTotal = totalBytes + candidateBytes;

      if (nextTotal > budget && selected.length > 0) {
        break;
      }

      selected.push(candidate);
      totalBytes = nextTotal;

      for (const hash of candidate.blobHashes) {
        selectedBlobHashes.add(hash);
      }
    }

    return selected.reverse();
  }

  private buildExportSnapshot(
    selectedChunks: PreparedExportChunk[],
    blobsByHash: Map<string, StoredBlob>
  ): {
    chunks: StoredChunk[];
    blobs: StoredBlob[];
    indexes: ExportIndexes;
  } {
    const chunks = selectedChunks.map((entry) => entry.chunk);
    const indexer = new EventIndexer();
    const blobHashes = new Set<string>();

    for (const chunk of selectedChunks) {
      indexer.addChunk(chunk.chunk.meta);
      indexer.addEvents(chunk.events);

      for (const hash of chunk.blobHashes) {
        blobHashes.add(hash);
      }
    }

    const blobs: StoredBlob[] = [];

    for (const hash of [...blobHashes].sort()) {
      const blob = blobsByHash.get(hash);

      if (blob) {
        blobs.push(blob);
      }
    }

    return {
      chunks,
      blobs,
      indexes: indexer.snapshot()
    };
  }

  private async createArchiveForSelection(
    selectedChunks: PreparedExportChunk[],
    blobsByHash: Map<string, StoredBlob>,
    exportPolicy: ResolvedExportPolicy,
    passphrase?: string
  ): Promise<PreparedArchive> {
    const exportData = this.buildExportSnapshot(selectedChunks, blobsByHash);
    const manifest = this.buildManifest(exportData.chunks, exportData.blobs.length);
    const events = selectedChunks.flatMap((chunk) => chunk.events);
    const encrypted = typeof passphrase === "string" && passphrase.length > 0;
    const privacyManifest = await buildPrivacyManifest({
      siteTitle: this.options.session.title,
      events,
      blobs: exportData.blobs,
      capturePolicy: this.options.capturePolicy,
      encrypted,
      transfer: buildExportTransferPolicy({
        capturePolicy: this.options.capturePolicy,
        encrypted,
        includeScreenshots: exportPolicy.includeScreenshots,
        includeScreenRecordings: exportPolicy.includeScreenRecordings,
        maxArchiveBytes: exportPolicy.maxArchiveBytes,
        recentWindowMs: exportPolicy.recentWindowMs
      })
    });
    if (exportPolicy.strictPrivacyScanner) {
      assertPrivacyScannerPassed(privacyManifest.scanner);
    }

    assertLowRiskOverrideAllowed(privacyManifest, this.options.capturePolicy);

    const archive = await createWebBlackboxArchive(
      {
        manifest,
        chunks: exportData.chunks,
        blobs: exportData.blobs,
        timeIndex: exportData.indexes.time,
        requestIndex: exportData.indexes.request,
        invertedIndex: exportData.indexes.inverted,
        privacyManifest
      },
      {
        passphrase
      }
    );

    return {
      ...archive,
      privacyManifest
    };
  }

  private async fitSelectionToArchiveLimit(
    selected: PreparedExportChunk[],
    blobsByHash: Map<string, StoredBlob>,
    exportPolicy: ResolvedExportPolicy,
    maxArchiveBytes: number,
    passphrase?: string
  ): Promise<{
    selected: PreparedExportChunk[];
    archive: PreparedArchive;
  }> {
    // Prefer whole chunks. If even the newest chunk is too large, a smaller
    // suffix of its events can still fit (notably with the SDK's 512 KiB chunks).
    const last = selected.at(-1);
    if (last) {
      for (const byEvent of [false, true]) {
        let left = 1;
        let right = (byEvent ? last.events.length : selected.length) - 1;
        let best: { selected: PreparedExportChunk[]; archive: PreparedArchive } | undefined;

        while (left <= right) {
          const dropCount = Math.floor((left + right) / 2);
          const candidate = byEvent
            ? [await this.reencodeChunk(last.chunk, last.events.slice(dropCount))]
            : selected.slice(dropCount);
          const archive = await this.createArchiveForSelection(
            candidate,
            blobsByHash,
            exportPolicy,
            passphrase
          );
          if (archive.bytes.byteLength <= maxArchiveBytes) {
            best = { selected: candidate, archive };
            right = dropCount - 1;
          } else {
            left = dropCount + 1;
          }
        }
        if (best) return best;
      }
    }
    throw new Error(
      "The archive cannot fit. Increase the archive size limit or exclude media and retry."
    );
  }

  private async buildIndexesFromChunks(chunks: StoredChunk[]): Promise<ExportIndexes> {
    const indexer = new EventIndexer();

    for (const chunk of chunks) {
      indexer.addChunk(chunk.meta);
      indexer.addEvents(await decodeChunkEvents(chunk.bytes, chunk.meta.codec));
    }

    return indexer.snapshot();
  }

  private async decodeEventsFromChunks(chunks: StoredChunk[]): Promise<WebBlackboxEvent[]> {
    const events: WebBlackboxEvent[] = [];

    for (const chunk of chunks) {
      events.push(...(await decodeChunkEvents(chunk.bytes, chunk.meta.codec)));
    }

    return events;
  }

  private buildManifest(chunks: StoredChunk[], blobCount: number): ExportManifest {
    const first = chunks.reduce((value, chunk) => Math.min(value, chunk.meta.tStart), Infinity);
    const last = chunks.reduce((value, chunk) => Math.max(value, chunk.meta.tEnd), -Infinity);
    const chunkCodec = chunks[0]?.meta.codec ?? this.chunkCodec;

    return {
      protocolVersion: 1,
      createdAt: new Date().toISOString(),
      mode: this.options.session.mode,
      site: {
        origin: sanitizeUrlForPrivacy(this.options.session.url),
        title: this.options.session.title
      },
      chunkCodec,
      redactionProfile: this.options.redactionProfile ?? {
        redactHeaders: [],
        redactCookieNames: [],
        redactBodyPatterns: [],
        blockedSelectors: [],
        hashSensitiveValues: true
      },
      stats: {
        eventCount: chunks.reduce((count, chunk) => count + chunk.meta.eventCount, 0),
        chunkCount: chunks.length,
        blobCount,
        durationMs: Math.max(0, last - first)
      }
    };
  }
}

function resolveExportPolicy(
  options: ExportBundleOptions,
  context: {
    latestEventTimestamp?: number;
    sessionStartedAt: number;
    sessionEndedAt?: number;
  }
): ResolvedExportPolicy {
  const includeScreenshots =
    typeof options.includeScreenshots === "boolean"
      ? options.includeScreenshots
      : DEFAULT_EXPORT_POLICY.includeScreenshots;
  const includeScreenRecordings =
    typeof options.includeScreenRecordings === "boolean"
      ? options.includeScreenRecordings
      : DEFAULT_EXPORT_POLICY.includeScreenRecordings;
  const requestedMaxArchiveBytes =
    options.maxArchiveBytes === null
      ? null
      : normalizeBoundedPositiveInt(
          options.maxArchiveBytes ?? DEFAULT_EXPORT_POLICY.maxArchiveBytes
        );
  // A size cap above the readers' default decompression budget would trim the
  // export to an archive they still refuse, so cap the trim target at it.
  const maxArchiveBytes =
    requestedMaxArchiveBytes === null
      ? null
      : Math.min(requestedMaxArchiveBytes, DEFAULT_ARCHIVE_DECOMPRESSION_LIMITS.maxTotalBytes);
  const recentWindowMs =
    options.recentWindowMs === null
      ? null
      : normalizeBoundedPositiveInt(options.recentWindowMs ?? DEFAULT_EXPORT_POLICY.recentWindowMs);
  const anchorTimestamp =
    typeof context.sessionEndedAt === "number"
      ? Math.max(
          context.latestEventTimestamp ?? Number.NEGATIVE_INFINITY,
          context.sessionEndedAt,
          context.sessionStartedAt
        )
      : Math.max(
          Date.now(),
          context.latestEventTimestamp ?? Number.NEGATIVE_INFINITY,
          context.sessionStartedAt
        );
  const cutoffTimestamp =
    recentWindowMs === null
      ? Number.NEGATIVE_INFINITY
      : Math.max(0, anchorTimestamp - recentWindowMs);

  return {
    includeScreenshots,
    includeScreenRecordings,
    maxArchiveBytes,
    recentWindowMs,
    cutoffTimestamp,
    strictPrivacyScanner: options.strictPrivacyScanner === true
  };
}

function shouldIncludeEvent(event: WebBlackboxEvent, exportPolicy: ResolvedExportPolicy): boolean {
  if (!exportPolicy.includeScreenshots && event.type === SCREENSHOT_EVENT_TYPE) {
    return false;
  }

  if (!exportPolicy.includeScreenRecordings && isScreenRecordingEvent(event)) {
    return false;
  }

  if (event.t < exportPolicy.cutoffTimestamp) {
    return false;
  }

  return true;
}

function assertLowRiskOverrideAllowed(
  privacyManifest: PrivacyManifest,
  policy: CapturePolicy | undefined
): void {
  if (policy?.encryption.archive !== "explicit-low-risk-override") {
    return;
  }

  if (!policy.encryption.overrideReasonRef) {
    throw new Error("Explicit low-risk export override requires an audit reason reference.");
  }

  const highRiskSummary = privacyManifest.categories.find(
    (summary) =>
      summary.high > 0 ||
      (LOW_RISK_OVERRIDE_BLOCKED_CATEGORIES.has(summary.category) && summary.unredacted > 0)
  );

  if (highRiskSummary) {
    throw new Error(
      `Explicit low-risk export override is not allowed for high-risk ${highRiskSummary.category} artifacts.`
    );
  }
}

function assertTrustedPlaintextExemptionEvidence(
  policy: CapturePolicy,
  trustedEvidenceRefs: readonly string[] | undefined
): void {
  if (policy.captureContext === "real-user") {
    throw new Error("Plaintext export exemptions are not allowed for real-user capture context.");
  }

  const evidenceRef = policy.captureContextEvidenceRef?.trim();

  if (
    !evidenceRef ||
    !isWellFormedCaptureContextEvidenceRef(policy.captureContext, evidenceRef) ||
    !trustedEvidenceRefs?.includes(evidenceRef)
  ) {
    throw new Error("Plaintext export exemption requires trusted capture context evidence.");
  }
}

function isWellFormedCaptureContextEvidenceRef(
  context: CapturePolicy["captureContext"],
  evidenceRef: string
): boolean {
  if (context === "local-debug") {
    return LOCAL_DEBUG_EVIDENCE_PATTERN.test(evidenceRef);
  }

  if (context === "synthetic") {
    return SYNTHETIC_EVIDENCE_PATTERN.test(evidenceRef);
  }

  return false;
}

function buildExportTransferPolicy(input: {
  capturePolicy?: CapturePolicy;
  encrypted: boolean;
  includeScreenshots: boolean;
  includeScreenRecordings: boolean;
  maxArchiveBytes: number | null;
  recentWindowMs: number | null;
}): NonNullable<PrivacyManifest["transfer"]> {
  return {
    destination: "local-download",
    archiveKeyEnvelope: input.encrypted
      ? (input.capturePolicy?.encryption.archiveKeyEnvelope ?? "passphrase")
      : "none",
    encrypted: input.encrypted,
    includeScreenshots: input.includeScreenshots,
    includeScreenRecordings: input.includeScreenRecordings,
    maxArchiveBytes: input.maxArchiveBytes,
    recentWindowMs: input.recentWindowMs,
    shareEligible: input.encrypted,
    computedAt: new Date().toISOString()
  };
}

function isScreenRecordingEvent(event: WebBlackboxEvent): boolean {
  return event.type.startsWith(SCREEN_RECORDING_EVENT_PREFIX);
}

function collectBlobHashesFromEvents(events: WebBlackboxEvent[]): string[] {
  const hashes = new Set<string>();

  for (const event of events) {
    collectBlobHashesFromUnknown(event.data, hashes);
  }

  return [...hashes].sort();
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
      for (const entry of current) {
        stack.push(entry);
      }
      continue;
    }

    for (const entry of Object.values(current as Record<string, unknown>)) {
      stack.push(entry);
    }
  }
}

function assertPrivacyClassifiedEvent(event: WebBlackboxEvent): void {
  if (!event.privacy) {
    throw new Error(`Event ${event.id} is missing privacy classification.`);
  }
}

function normalizeBoundedPositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }

  return Math.max(1, Math.round(value));
}

function resolveChunkCodec(
  codec: (typeof CHUNK_CODECS)[number] | undefined
): (typeof CHUNK_CODECS)[number] {
  if (!codec) {
    return "none";
  }

  return CHUNK_CODECS.includes(codec) ? codec : "none";
}
