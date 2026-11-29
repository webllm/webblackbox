import JSZip from "jszip";

import type {
  ArchiveDecompressionLimits,
  ChunkCodec,
  ChunkTimeIndexEntry,
  EventLevel,
  ExportManifest,
  HashesManifest,
  InvertedIndexEntry,
  PrivacyManifest,
  RequestIndexEntry,
  WebBlackboxEvent,
  WebBlackboxEventType
} from "@webblackbox/protocol";
import {
  ARCHIVE_INTEGRITY_PATH,
  ArchiveDecompressionLimitError,
  assertArchiveDecompressionLimits,
  assertEncryptedArchiveCoverage,
  eventTimeBounds,
  extractRequestId,
  inferBlobMime,
  readArchiveEntryBytes,
  resolveArchiveDecompressionLimits
} from "@webblackbox/protocol";

/** Player lifecycle status. */
export type PlayerStatus = "idle" | "loaded";

/** Supported input payloads when opening an archive. */
export type PlayerOpenInput = ArrayBuffer | Uint8Array | Blob;

/** Optional archive open settings. */
export type PlayerOpenOptions = {
  passphrase?: string;
  range?: PlayerRange;
  /** Overrides the decompression budget applied to untrusted archives. */
  limits?: Partial<ArchiveDecompressionLimits>;
};

/** Monotonic-time query range in milliseconds. */
export type PlayerRange = {
  monoStart?: number;
  monoEnd?: number;
};

/** Event query filter model. */
export type PlayerQuery = {
  range?: PlayerRange;
  types?: WebBlackboxEventType[];
  levels?: EventLevel[];
  text?: string;
  requestId?: string;
  limit?: number;
  offset?: number;
};

/** Ranked full-text search hit for an event. */
export type PlayerSearchResult = {
  eventId: string;
  score: number;
  event: WebBlackboxEvent;
};

/** Aggregated user action span. */
export type ActionSpan = {
  actId: string;
  startMono: number;
  endMono: number;
  eventIds: string[];
  triggerEventId: string;
  requestCount: number;
  errorCount: number;
};

/** Action timeline row with network/error/screenshot context. */
export type ActionTimelineEntry = {
  actId: string;
  triggerEventId: string;
  triggerType: string | null;
  startMono: number;
  endMono: number;
  durationMs: number;
  eventCount: number;
  requestCount: number;
  errorCount: number;
  requests: Array<{
    reqId: string;
    method: string;
    url: string;
    status: number | null;
    failed: boolean;
    durationMs: number;
  }>;
  errors: Array<{
    eventId: string;
    type: string;
    mono: number;
    message: string | null;
  }>;
  screenshot: {
    eventId: string;
    mono: number;
    shotId: string | null;
    reason: string | null;
    format: string | null;
    size: number | null;
  } | null;
};

/** Replay confidence row that links action, request/response, error, and screenshot evidence. */
export type ReplayDiagnosticEntry = {
  actId: string;
  confidence: "high" | "medium" | "low";
  triggerEventId: string;
  triggerType: string | null;
  causeChain: string[];
  requestResponseDiffs: Array<{
    reqId: string;
    method: string;
    url: string;
    capturedStatus: number | null;
    failed: boolean;
    hasRequestBody: boolean;
    hasResponseBody: boolean;
    responseBodySize: number | null;
  }>;
  errorMessages: string[];
  screenshotEventId: string | null;
};

/** Concrete request/response comparison for replay confidence and debugging. */
export type RequestResponseDiff = {
  reqId: string;
  method: string;
  url: string;
  status: number | null;
  requestBodyBytes: number;
  responseBodyBytes: number;
  bodySizeDeltaBytes: number;
  requestHeaderNames: string[];
  responseHeaderNames: string[];
  missingReplayInputs: string[];
};

/** Cached derived analysis view. */
export type PlayerDerivedView = {
  actionSpans: ActionSpan[];
  totals: {
    events: number;
    errors: number;
    requests: number;
  };
};

/** Parsed archive metadata and indexes. */
export type PlayerArchive = {
  /** A legacy archive can carry a private page title in its public header. */
  hasPublicPageTitle?: boolean;
  manifest: ExportManifest;
  timeIndex: ChunkTimeIndexEntry[];
  requestIndex: RequestIndexEntry[];
  invertedIndex: InvertedIndexEntry[];
  integrity: HashesManifest;
  privacyManifest: PrivacyManifest | null;
};

/** Explainable privacy posture for export/share preflight review. */
export type PrivacyProtectionReport = {
  encrypted: boolean;
  redaction: {
    hashSensitiveValues: boolean;
    headers: string[];
    cookieNames: string[];
    bodyPatterns: string[];
    blockedSelectors: string[];
    strategy: string[];
  };
  detected: {
    redactedMarkers: number;
    hashedSensitiveValues: number;
    sensitiveKeyMentions: number;
  };
  scanner: {
    preEncryption: boolean;
    status: "passed" | "blocked" | "unknown";
    findingCount: number;
  };
};

/** Bounded sensitive-data preview for export/share review before publishing an archive. */
export type SensitiveDataPreview = {
  totalMatches: number;
  samples: Array<{
    eventId: string;
    type: WebBlackboxEventType;
    mono: number;
    reason: "redacted-marker" | "hashed-value" | "sensitive-pattern";
    snippet: string;
  }>;
};

/** Normalized request waterfall entry. */
export type NetworkWaterfallEntry = {
  reqId: string;
  /** Native request ID when multiple recording scopes reused it. */
  recordedRequestId?: string;
  /** Each redirect response is recorded on the next CDP request event. */
  redirects?: Array<{
    requestEventId: string;
    nextRequestEventId: string;
    url?: string;
    status: number;
  }>;
  url: string;
  method: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  startMono: number;
  endMono: number;
  durationMs: number;
  startWallTime: number;
  endWallTime: number;
  failed: boolean;
  errorText?: string;
  actionId?: string;
  encodedDataLength?: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBodyText?: string;
  responseBodyHash?: string;
  responseBodySize?: number;
  eventIds: string[];
};

/** Classifies recorded HTTP and transport outcomes independently for one request. */
export function classifyNetworkOutcome(entry: { failed: boolean; status?: number | null }) {
  const httpError =
    typeof entry.status === "number" && Number.isFinite(entry.status) && entry.status >= 400;
  return { httpError, transportFailed: entry.failed, isFailure: httpError || entry.failed };
}

/** Realtime network stream entry (WebSocket/SSE). */
export type RealtimeNetworkEntry = {
  eventId: string;
  eventType: WebBlackboxEventType;
  protocol: "ws" | "sse";
  mono: number;
  t: number;
  streamId?: string;
  direction?: "sent" | "received" | "unknown";
  phase?: string;
  url?: string;
  opcode?: number;
  payloadLength?: number;
  payloadPreview?: string;
  snapshot?: unknown;
};

/** Storage event timeline entry. */
export type StorageTimelineEntry = {
  eventId: string;
  eventType: WebBlackboxEventType;
  t: number;
  mono: number;
  kind: "cookie" | "local" | "session" | "idb" | "cache" | "sw" | "unknown";
  operation?: string;
  hash?: string;
  mode?: string;
  count?: number;
  reason?: string;
  snapshot?: unknown;
};

/** Performance artifact timeline entry. */
export type PerformanceArtifactEntry = {
  eventId: string;
  eventType: WebBlackboxEventType;
  t: number;
  mono: number;
  kind: "trace" | "cpu" | "heap" | "longtask" | "vitals" | "other";
  hash?: string;
  size?: number;
  reason?: string;
  snapshot?: unknown;
};

/** Session-vs-session comparison summary. */
export type PlayerComparison = {
  leftSessionId: string;
  rightSessionId: string;
  /** @deprecated Use leftSessionId instead. */
  leftSid: string;
  /** @deprecated Use rightSessionId instead. */
  rightSid: string;
  eventDelta: number;
  errorDelta: number;
  requestDelta: number;
  durationDeltaMs: number;
  typeDeltas: Array<{
    type: string;
    left: number;
    right: number;
    delta: number;
  }>;
  endpointRegressions: Array<{
    endpoint: string;
    method: string;
    leftCount: number;
    rightCount: number;
    countDelta: number;
    leftFailed: number;
    rightFailed: number;
    failedDelta: number;
    leftFailureRate: number;
    rightFailureRate: number;
    failureRateDelta: number;
    leftP95DurationMs: number;
    rightP95DurationMs: number;
    p95DurationDeltaMs: number;
  }>;
};

/** Storage-only comparison summary. */
export type StorageComparison = {
  leftEvents: number;
  rightEvents: number;
  kindDeltas: Array<{
    kind: StorageTimelineEntry["kind"];
    left: number;
    right: number;
    delta: number;
  }>;
  hashOnlyLeft: string[];
  hashOnlyRight: string[];
};

/** Bug report generation options. */
export type BugReportOptions = {
  title?: string;
  range?: PlayerRange;
  maxItems?: number;
};

/** Playwright script generation options. */
export type PlaywrightScriptOptions = {
  name?: string;
  range?: PlayerRange;
  startUrl?: string;
  maxActions?: number;
  includeHarReplay?: boolean;
};

/** Playwright mock script generation options. */
export type PlaywrightMockScriptOptions = PlaywrightScriptOptions & {
  maxMocks?: number;
};

/** Shared options for team issue template generation. */
export type TeamIssueTemplateOptions = {
  title?: string;
  range?: PlayerRange;
  maxItems?: number;
  labels?: string[];
  assignees?: string[];
  issueType?: string;
  projectKey?: string;
  priority?: string;
};

/** GitHub issue payload generated from a session. */
export type GitHubIssueTemplate = {
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
};

/** Jira issue payload generated from a session. */
export type JiraIssueTemplate = {
  fields: {
    summary: string;
    description: string;
    issuetype: {
      name: string;
    };
    labels: string[];
    project?: {
      key: string;
    };
    priority?: {
      name: string;
    };
  };
};

/** DOM snapshot reference entry from the timeline. */
export type DomSnapshotRef = {
  eventId: string;
  mono: number;
  t: number;
  snapshotId?: string;
  contentHash?: string;
  source?: string;
  nodeCount?: number;
  reason?: string;
};

/** DOM diff timeline query options. */
export type DomDiffTimelineOptions = {
  range?: PlayerRange;
  limit?: number;
};

/** Result of diffing two DOM snapshots. */
export type DomDiffResult = {
  previous: DomSnapshotRef;
  current: DomSnapshotRef;
  addedPaths: string[];
  removedPaths: string[];
  changedPaths: string[];
  summary: {
    added: number;
    removed: number;
    changed: number;
  };
};

type BlobRef = {
  path: string;
  mime: string;
};

type ArchiveEncryptedFileMeta = {
  ivBase64: string;
};

type NodeZlibOptions = {
  maxOutputLength?: number;
};

type NodeZlibLike = {
  gunzipSync?: (input: Uint8Array, options?: NodeZlibOptions) => Uint8Array;
  brotliDecompressSync?: (input: Uint8Array, options?: NodeZlibOptions) => Uint8Array;
  zstdDecompressSync?: (input: Uint8Array, options?: NodeZlibOptions) => Uint8Array;
};

const ACTION_TRIGGER_TYPES = new Set<WebBlackboxEventType>([
  "user.click",
  "user.dblclick",
  "user.keydown",
  "user.input",
  "user.submit",
  "user.marker",
  "nav.commit"
]);

const NETWORK_EVENT_TYPES = new Set<WebBlackboxEventType>([
  "network.request",
  "network.response",
  "network.finished",
  "network.failed",
  "network.redirect",
  "network.body"
]);

const STORAGE_EVENT_PREFIXES = [
  "storage.cookie.",
  "storage.local.",
  "storage.session.",
  "storage.idb.",
  "storage.cache.",
  "storage.sw."
] as const;

const DEFAULT_ACTION_WINDOW_MS = 1500;
const DEFAULT_TIMELINE_SCREENSHOT_LOOKAHEAD_MS = 2000;
const DEFAULT_TIMELINE_REQUEST_LIMIT = 5;
const DEFAULT_TIMELINE_ERROR_LIMIT = 5;
const DEFAULT_DECODED_CHUNK_CACHE_SIZE = 12;
const STREAM_CODEC_TIMEOUT_MS = 5_000;

type EventChunkSource = {
  chunkId: string;
  path: string;
  seq: number;
  monoStart: number;
  monoEnd: number;
  bytes: Uint8Array;
};

type EventChunkDescriptor = {
  chunkId: string;
  path: string;
  seq: number;
  monoStart: number;
  monoEnd: number;
  codec: ChunkCodec;
};

/**
 * Main SDK entry for loading, querying, and exporting insights from `.webblackbox` archives.
 */
export class WebBlackboxPlayer {
  /** Current player status (always `loaded` for opened instances). */
  public readonly status: PlayerStatus = "loaded";

  /** Parsed archive metadata and indexes. */
  public readonly archive: PlayerArchive;

  private readonly zip: JSZip;

  private readonly eventChunks: EventChunkSource[];

  private readonly decodedChunkCache = new Map<string, WebBlackboxEvent[]>();

  private allEventsCache: WebBlackboxEvent[] | null = null;

  private allDerivedCache: PlayerDerivedView | null = null;

  private networkScopes: ReturnType<typeof indexNetworkScopes> | null = null;

  private allNetworkWaterfallCache: NetworkWaterfallEntry[] | null = null;

  private allStorageTimelineCache: StorageTimelineEntry[] | null = null;

  private allPerformanceArtifactsCache: PerformanceArtifactEntry[] | null = null;

  private readonly requestToEventIds = new Map<string, string[]>();

  private readonly inverted = new Map<string, string[]>();

  private readonly blobsByHash = new Map<string, BlobRef>();

  private readonly archiveKey: CryptoKey | null;

  private readonly encryptedFiles: Record<string, ArchiveEncryptedFileMeta>;

  private constructor(
    zip: JSZip,
    archive: PlayerArchive,
    eventChunks: EventChunkSource[],
    archiveKey: CryptoKey | null,
    encryptedFiles: Record<string, ArchiveEncryptedFileMeta>
  ) {
    this.zip = zip;
    this.archive = archive;
    this.archiveKey = archiveKey;
    this.encryptedFiles = encryptedFiles;
    this.eventChunks = [...eventChunks].sort((left, right) => left.seq - right.seq);

    for (const entry of archive.requestIndex) {
      this.requestToEventIds.set(entry.reqId, [...entry.eventIds]);
    }

    for (const entry of archive.invertedIndex) {
      this.inverted.set(entry.term.toLowerCase(), [...entry.eventIds]);
    }

    for (const path of Object.keys(zip.files)) {
      const parsed = parseBlobPath(path);

      if (!parsed) {
        continue;
      }

      const blobRef: BlobRef = {
        path,
        mime: inferBlobMime(parsed.extension)
      };

      // Always register exact path lookups to avoid collisions across extensions.
      this.blobsByHash.set(path, blobRef);

      setBlobAliasIfAbsent(this.blobsByHash, parsed.hash, blobRef);
      setBlobAliasIfAbsent(this.blobsByHash, `sha256-${parsed.hash}`, blobRef);
    }
  }

  /** Returns all events in the current loaded range. */
  public get events(): WebBlackboxEvent[] {
    return this.query();
  }

  /** Opens a WebBlackbox archive from bytes, buffer, or Blob input. */
  public static async open(
    input: PlayerOpenInput,
    options: PlayerOpenOptions = {}
  ): Promise<WebBlackboxPlayer> {
    const bytes = await normalizeOpenInput(input);
    const zip = await JSZip.loadAsync(bytes);
    const limits = resolveArchiveDecompressionLimits(options.limits);
    assertArchiveDecompressionLimits(zip.files, limits);

    const manifest = await readJson<ExportManifest>(zip, "manifest.json");
    const archiveKey = await resolveArchiveReadKey(manifest, options.passphrase);
    const encryptedFiles = manifest.encryption?.files ?? {};

    if (manifest.encryption) {
      assertEncryptedArchiveCoverage(zip.files, encryptedFiles);
    }

    const integrity = await readIntegrityManifest(zip, archiveKey, encryptedFiles);
    assertArchiveFileSet(zip, integrity);
    await assertManifestIntegrity(zip, integrity);
    const hasPublicPageTitle = Boolean(manifest.site.title);
    const site = await readOptionalIntegrityArchiveJson<{ title?: string }>(
      zip,
      integrity,
      "privacy/site.json",
      archiveKey,
      encryptedFiles
    );
    if (typeof site?.title === "string") manifest.site.title = site.title;
    const timeIndex = await readIntegrityArchiveJson<ChunkTimeIndexEntry[]>(
      zip,
      integrity,
      "index/time.json",
      archiveKey,
      encryptedFiles
    );
    const requestIndex = await readIntegrityArchiveJson<RequestIndexEntry[]>(
      zip,
      integrity,
      "index/req.json",
      archiveKey,
      encryptedFiles
    );
    const invertedIndex = await readIntegrityArchiveJson<InvertedIndexEntry[]>(
      zip,
      integrity,
      "index/inv.json",
      archiveKey,
      encryptedFiles
    );
    const privacyManifest = await readOptionalIntegrityArchiveJson<PrivacyManifest>(
      zip,
      integrity,
      "privacy/manifest.json",
      archiveKey,
      encryptedFiles
    );
    const eventChunks = await readEventChunkSources(
      zip,
      archiveKey,
      encryptedFiles,
      {
        range: options.range,
        timeIndex,
        defaultCodec: manifest.chunkCodec,
        limits
      },
      integrity
    );

    return new WebBlackboxPlayer(
      zip,
      {
        manifest,
        hasPublicPageTitle,
        timeIndex,
        requestIndex,
        invertedIndex,
        integrity,
        privacyManifest
      },
      eventChunks,
      archiveKey,
      encryptedFiles
    );
  }

  /** Queries events using range/type/level/text/request filters. */
  public query(query: PlayerQuery = {}): WebBlackboxEvent[] {
    if (
      query.range?.monoStart !== undefined &&
      query.range?.monoEnd !== undefined &&
      query.range.monoStart > query.range.monoEnd
    ) {
      return [];
    }

    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.max(1, query.limit ?? Number.POSITIVE_INFINITY);
    const types = query.types ? new Set(query.types) : null;
    const levels = query.levels ? new Set(query.levels) : null;
    const text = query.text?.trim().toLowerCase();
    const scope = query.requestId?.startsWith("wb-scope:")
      ? this.getNetworkScopes().byKey.get(query.requestId)
      : undefined;
    const rawRequestId = scope?.raw ?? query.requestId;
    const indexedRequestIds =
      scope?.events ?? (rawRequestId ? this.requestToEventIds.get(rawRequestId) : null);
    const requestedIds = query.requestId && indexedRequestIds ? new Set(indexedRequestIds) : null;
    const textCandidateIds = text ? collectInvertedCandidateIds(this.inverted, text) : null;
    const candidateIds = intersectCandidateIds(requestedIds, textCandidateIds);
    const sourceEvents = isRangeUnbounded(query.range) ? this.getAllEvents() : null;
    const isUnfilteredFullQuery =
      sourceEvents !== null &&
      offset === 0 &&
      !Number.isFinite(limit) &&
      !query.requestId &&
      !types &&
      !levels &&
      !text;

    if (isUnfilteredFullQuery) {
      return sourceEvents;
    }

    if (candidateIds && candidateIds.size === 0) {
      return [];
    }

    const matched: WebBlackboxEvent[] = [];
    let skipped = 0;

    const collectMatch = (event: WebBlackboxEvent): boolean => {
      if (candidateIds && !candidateIds.has(event.id)) {
        return false;
      }

      if (rawRequestId && extractRequestId(event) !== rawRequestId) {
        return false;
      }

      if (!withinRange(event, query.range)) {
        return false;
      }

      if (types && !types.has(event.type)) {
        return false;
      }

      if (levels && (!event.lvl || !levels.has(event.lvl))) {
        return false;
      }

      if (text && !matchesText(event, text)) {
        return false;
      }

      if (skipped < offset) {
        skipped += 1;
        return false;
      }

      matched.push(event);
      return matched.length >= limit;
    };

    if (sourceEvents) {
      for (const event of sourceEvents) {
        if (collectMatch(event)) {
          return matched;
        }
      }

      return matched;
    }

    for (const chunk of this.getChunksForRange(query.range)) {
      const chunkEvents = this.getChunkEvents(chunk);

      for (const event of chunkEvents) {
        if (collectMatch(event)) {
          return matched;
        }
      }
    }

    return matched;
  }

  /** Full-text search over indexed terms and event payloads. */
  public search(term: string, limit = 100): PlayerSearchResult[] {
    const normalizedTerm = term.trim().toLowerCase();

    if (!normalizedTerm) {
      return [];
    }

    const eventIds = this.inverted.get(normalizedTerm);
    const ranked = new Map<string, number>();
    const candidateIds = collectInvertedCandidateIds(this.inverted, normalizedTerm);
    const eventsById = new Map<string, WebBlackboxEvent>();

    if (eventIds) {
      for (const eventId of eventIds) {
        ranked.set(eventId, 10);
      }
    }

    for (const event of this.getAllEvents()) {
      if (candidateIds && !candidateIds.has(event.id)) {
        continue;
      }

      const score = computeTextScore(event, normalizedTerm);

      if (score <= 0 && !ranked.has(event.id)) {
        continue;
      }

      const previous = ranked.get(event.id) ?? 0;
      ranked.set(event.id, Math.max(previous, score));
      eventsById.set(event.id, event);
    }

    return [...ranked.entries()]
      .map(([eventId, score]) => ({ eventId, score, event: eventsById.get(eventId) }))
      .filter((entry): entry is { eventId: string; score: number; event: WebBlackboxEvent } =>
        Boolean(entry.event)
      )
      .sort((left, right) => right.score - left.score || left.event.mono - right.event.mono)
      .slice(0, Math.max(1, limit));
  }

  private getChunksForRange(range?: PlayerRange): EventChunkSource[] {
    if (!range) {
      return this.eventChunks;
    }

    return this.eventChunks.filter((chunk) => chunkSourceIntersectsRange(chunk, range));
  }

  private getAllEvents(): WebBlackboxEvent[] {
    if (this.allEventsCache) {
      return this.allEventsCache;
    }

    const events: WebBlackboxEvent[] = [];

    for (const chunk of this.eventChunks) {
      events.push(...this.getChunkEvents(chunk));
    }

    this.allEventsCache = events;
    return events;
  }

  private getChunkEvents(chunk: EventChunkSource): WebBlackboxEvent[] {
    const cached = this.decodedChunkCache.get(chunk.chunkId);

    if (cached) {
      this.decodedChunkCache.delete(chunk.chunkId);
      this.decodedChunkCache.set(chunk.chunkId, cached);
      return cached;
    }

    const parsed = parseChunkEvents(chunk);
    this.decodedChunkCache.set(chunk.chunkId, parsed);

    while (this.decodedChunkCache.size > DEFAULT_DECODED_CHUNK_CACHE_SIZE) {
      const oldest = this.decodedChunkCache.keys().next().value;

      if (!oldest) {
        break;
      }

      this.decodedChunkCache.delete(oldest);
    }

    return parsed;
  }

  private findEventById(eventId: string): WebBlackboxEvent | null {
    if (!eventId.trim()) {
      return null;
    }

    if (this.allEventsCache) {
      return this.allEventsCache.find((entry) => entry.id === eventId) ?? null;
    }

    for (const chunk of this.eventChunks) {
      const event = this.getChunkEvents(chunk).find((entry) => entry.id === eventId);

      if (event) {
        return event;
      }
    }

    return null;
  }

  /** Resolves a stored blob by hash or blob path alias. */
  public async getBlob(hash: string): Promise<{ mime: string; bytes: Uint8Array } | null> {
    const blob = resolveBlobByKey(this.blobsByHash, hash);

    if (!blob) {
      return null;
    }

    const file = this.zip.file(blob.path);

    if (!file) {
      return null;
    }

    const rawBytes = await readArchiveEntryBytes(blob.path, file);
    await assertArchiveFileIntegrity(this.zip, this.archive.integrity, blob.path, rawBytes);
    const bytes = await this.decryptArchiveFile(blob.path, rawBytes);

    return {
      mime: blob.mime,
      bytes
    };
  }

  /** Builds action-span aggregates and total counters for the selected range. */
  public buildDerived(range?: PlayerRange): PlayerDerivedView {
    if (isRangeUnbounded(range) && this.allDerivedCache) {
      return this.allDerivedCache;
    }

    const scoped = this.query({ range });
    const explicitSpans = new Map<string, ActionSpan>();
    const derivedSpans: ActionSpan[] = [];
    let openDerivedSpan: ActionSpan | null = null;

    for (const event of scoped) {
      if (event.ref?.act) {
        const current =
          explicitSpans.get(event.ref.act) ?? createActionSpan(event.ref.act, event.id, event.mono);
        current.endMono = Math.max(current.endMono, event.mono);
        current.eventIds.push(event.id);
        updateActionStats(current, event);
        explicitSpans.set(event.ref.act, current);
        continue;
      }

      if (ACTION_TRIGGER_TYPES.has(event.type)) {
        if (openDerivedSpan) {
          derivedSpans.push(openDerivedSpan);
        }

        openDerivedSpan = createActionSpan(`derived:${event.id}`, event.id, event.mono);
        openDerivedSpan.eventIds.push(event.id);
        updateActionStats(openDerivedSpan, event);
        continue;
      }

      if (!openDerivedSpan) {
        continue;
      }

      if (event.mono - openDerivedSpan.startMono > DEFAULT_ACTION_WINDOW_MS) {
        derivedSpans.push(openDerivedSpan);
        openDerivedSpan = null;
        continue;
      }

      openDerivedSpan.eventIds.push(event.id);
      openDerivedSpan.endMono = event.mono;
      updateActionStats(openDerivedSpan, event);
    }

    if (openDerivedSpan) {
      derivedSpans.push(openDerivedSpan);
    }

    const actionSpans = [...explicitSpans.values(), ...derivedSpans].sort(
      (left, right) => left.startMono - right.startMono
    );

    const totals = {
      events: scoped.length,
      errors: scoped.filter(isErrorEvent).length,
      requests: scoped.filter((event) => event.type === "network.request").length
    };

    const derived = {
      actionSpans,
      totals
    };

    if (isRangeUnbounded(range)) {
      this.allDerivedCache = derived;
    }

    return derived;
  }

  /** Builds a privacy/export preflight report that explains configured redaction and detected evidence. */
  public getPrivacyProtectionReport(range?: PlayerRange): PrivacyProtectionReport {
    const profile = this.archive.manifest.redactionProfile;
    const events = this.query({ range });
    const counters = countPrivacySignals(events, profile.redactBodyPatterns);

    return {
      encrypted: Boolean(this.archive.manifest.encryption),
      redaction: {
        hashSensitiveValues: profile.hashSensitiveValues,
        headers: [...profile.redactHeaders].sort(),
        cookieNames: [...profile.redactCookieNames].sort(),
        bodyPatterns: [...profile.redactBodyPatterns].sort(),
        blockedSelectors: [...profile.blockedSelectors].sort(),
        strategy: describeRedactionStrategy(profile)
      },
      detected: counters,
      scanner: this.archive.privacyManifest
        ? {
            preEncryption: this.archive.privacyManifest.scanner.preEncryption,
            status: this.archive.privacyManifest.scanner.status,
            findingCount: this.archive.privacyManifest.scanner.findings.length
          }
        : {
            preEncryption: false,
            status: "unknown",
            findingCount: 0
          }
    };
  }

  /** Returns bounded redaction evidence samples so users can review sensitive data before export/share. */
  public getSensitiveDataPreview(
    options: {
      range?: PlayerRange;
      limit?: number;
    } = {}
  ): SensitiveDataPreview {
    const limit = Math.max(1, options.limit ?? 25);
    const patterns = this.archive.manifest.redactionProfile.redactBodyPatterns;
    const samples: SensitiveDataPreview["samples"] = [];
    let totalMatches = 0;

    for (const event of this.query({ range: options.range })) {
      const matches = collectSensitivePreviewMatches(event, patterns);
      totalMatches += matches.length;

      for (const match of matches) {
        if (samples.length >= limit) {
          continue;
        }

        samples.push(match);
      }
    }

    return {
      totalMatches,
      samples
    };
  }

  /** Builds per-action timeline rows with related requests/errors/screenshots. */
  public getActionTimeline(
    options: {
      range?: PlayerRange;
      limit?: number;
      screenshotLookaheadMs?: number;
      requestLimit?: number;
      errorLimit?: number;
      derived?: PlayerDerivedView;
    } = {}
  ): ActionTimelineEntry[] {
    const { range } = options;
    const limit = Math.max(1, options.limit ?? Number.POSITIVE_INFINITY);
    const screenshotLookaheadMs = Math.max(
      0,
      options.screenshotLookaheadMs ?? DEFAULT_TIMELINE_SCREENSHOT_LOOKAHEAD_MS
    );
    const requestLimit = Math.max(1, options.requestLimit ?? DEFAULT_TIMELINE_REQUEST_LIMIT);
    const errorLimit = Math.max(1, options.errorLimit ?? DEFAULT_TIMELINE_ERROR_LIMIT);
    const derived = options.derived ?? this.buildDerived(range);
    const scopedEvents = this.query({ range });
    const scopedById = new Map(scopedEvents.map((event) => [event.id, event]));
    const requestById = new Map(
      this.getNetworkWaterfall(range).map((entry) => [entry.reqId, entry])
    );
    const qualified = new Map<string, string>();
    for (const entry of requestById.values()) {
      if (entry.recordedRequestId) for (const id of entry.eventIds) qualified.set(id, entry.reqId);
    }
    const screenshots = this.query({
      range,
      types: ["screen.screenshot"]
    }).sort(compareEventsByMono);
    const errorEvents = scopedEvents.filter(isErrorEvent).sort(compareEventsByMono);

    return derived.actionSpans.slice(0, limit).map((span) => {
      const spanEvents = span.eventIds
        .map((eventId) => scopedById.get(eventId))
        .filter((event): event is WebBlackboxEvent => Boolean(event));
      const requestIds = [
        ...new Set(
          spanEvents
            .map((event) => qualified.get(event.id) ?? extractRequestId(event))
            .filter(isNonEmptyString)
        )
      ];
      const requests = requestIds
        .map((reqId) => requestById.get(reqId))
        .filter((entry): entry is NetworkWaterfallEntry => Boolean(entry))
        .sort((left, right) => left.startMono - right.startMono)
        .slice(0, requestLimit)
        .map((entry) => ({
          reqId: entry.reqId,
          method: entry.method,
          url: entry.url,
          status: typeof entry.status === "number" ? entry.status : null,
          failed: entry.failed,
          durationMs: roundTo(entry.durationMs, 2)
        }));
      const errors = findActionErrors(span, errorEvents, screenshotLookaheadMs, errorLimit);
      const triggerEvent = scopedById.get(span.triggerEventId);
      const screenshot = findActionScreenshot(span, screenshots, screenshotLookaheadMs);

      return {
        actId: span.actId,
        triggerEventId: span.triggerEventId,
        triggerType: triggerEvent?.type ?? null,
        startMono: span.startMono,
        endMono: span.endMono,
        durationMs: roundTo(span.endMono - span.startMono, 2),
        eventCount: span.eventIds.length,
        requestCount: span.requestCount,
        errorCount: span.errorCount,
        requests,
        errors,
        screenshot
      };
    });
  }

  /** Builds trusted-replay diagnostics by joining actions with network, errors, and screenshot evidence. */
  public getReplayDiagnostics(
    options: {
      range?: PlayerRange;
      limit?: number;
      actions?: ActionTimelineEntry[];
      waterfall?: NetworkWaterfallEntry[];
    } = {}
  ): ReplayDiagnosticEntry[] {
    const limit = Math.max(1, options.limit ?? Number.POSITIVE_INFINITY);
    const actions = (
      options.actions ??
      this.getActionTimeline({
        range: options.range,
        limit
      })
    ).slice(0, limit);
    const waterfall = options.waterfall ?? this.getNetworkWaterfall(options.range);
    const requestById = new Map(waterfall.map((entry) => [entry.reqId, entry]));

    return actions.map((action) => {
      const requestResponseDiffs = action.requests.map((request) => {
        const full = requestById.get(request.reqId);

        return {
          reqId: request.reqId,
          method: request.method,
          url: request.url,
          capturedStatus: request.status,
          failed: request.failed,
          hasRequestBody: Boolean(full?.requestBodyText),
          hasResponseBody: Boolean(full?.responseBodyHash),
          responseBodySize: full?.responseBodySize ?? null
        };
      });
      const errorMessages = action.errors
        .map((error) => error.message)
        .filter((message): message is string => Boolean(message));
      const causeChain = buildReplayCauseChain(action, requestResponseDiffs, errorMessages);

      return {
        actId: action.actId,
        confidence: resolveReplayConfidence(action, requestResponseDiffs),
        triggerEventId: action.triggerEventId,
        triggerType: action.triggerType,
        causeChain,
        requestResponseDiffs,
        errorMessages,
        screenshotEventId: action.screenshot?.eventId ?? null
      };
    });
  }

  private getNetworkScopes(allNetworkEvents?: WebBlackboxEvent[]) {
    if (this.networkScopes) return this.networkScopes;
    if (!allNetworkEvents) {
      allNetworkEvents = [];
      for (const chunk of this.eventChunks) {
        // Scope identities span the reader's loaded chunks. A bounded query still
        // reports parse errors only for chunks that its own time range actually reads.
        let events: WebBlackboxEvent[];
        try {
          events = this.getChunkEvents(chunk);
        } catch {
          continue;
        }
        for (const event of events)
          if (NETWORK_EVENT_TYPES.has(event.type)) allNetworkEvents.push(event);
      }
    }
    this.networkScopes = indexNetworkScopes(allNetworkEvents);
    return this.networkScopes;
  }

  /** Returns normalized network waterfall entries sorted by start time. */
  public getNetworkWaterfall(range?: PlayerRange): NetworkWaterfallEntry[] {
    if (isRangeUnbounded(range) && this.allNetworkWaterfallCache) {
      return this.allNetworkWaterfallCache;
    }

    const scoped = this.query({ range }).filter((event) => NETWORK_EVENT_TYPES.has(event.type));
    if (!scoped.length) return [];
    const scopes = this.getNetworkScopes(isRangeUnbounded(range) ? scoped : undefined);
    const groups = new Map<string, WebBlackboxEvent[]>();
    for (const event of scoped) {
      const id = scopes.byEvent.get(event.id) ?? extractRequestId(event);
      if (!id) continue;
      const group = groups.get(id);
      if (group) group.push(event);
      else groups.set(id, [event]);
    }
    const waterfall = Array.from(groups, ([id, events]) => {
      const bucket = buildNetworkBucket(id, events);
      bucket.recordedRequestId = scopes.byKey.get(id)?.raw;
      return toNetworkEntry(bucket);
    }).sort(
      (left, right) => left.startMono - right.startMono || left.reqId.localeCompare(right.reqId)
    );

    if (isRangeUnbounded(range)) {
      this.allNetworkWaterfallCache = waterfall;
    }

    return waterfall;
  }

  /** Returns all events that reference a specific request id. */
  public getRequestEvents(reqId: string): WebBlackboxEvent[] {
    return this.query({ requestId: reqId }).sort((left, right) => left.mono - right.mono);
  }

  /** Builds a concrete request/response diff including body sizes and missing replay inputs. */
  public async getRequestResponseDiff(reqId: string): Promise<RequestResponseDiff | null> {
    const entry = this.getNetworkWaterfall().find((item) => item.reqId === reqId);

    if (!entry) {
      return null;
    }

    const responseBody = entry.responseBodyHash ? await this.getBlob(entry.responseBodyHash) : null;
    const requestBodyBytes = byteLengthUtf8(entry.requestBodyText ?? "");
    const responseBodyBytes = responseBody?.bytes.byteLength ?? 0;
    const missingReplayInputs = [];

    if (!entry.requestBodyText && !["GET", "HEAD"].includes(entry.method.toUpperCase())) {
      missingReplayInputs.push("request-body");
    }

    if (!entry.responseBodyHash) {
      missingReplayInputs.push("response-body");
    }

    return {
      reqId: entry.reqId,
      method: entry.method,
      url: entry.url,
      status: entry.status ?? null,
      requestBodyBytes,
      responseBodyBytes,
      bodySizeDeltaBytes: responseBodyBytes - requestBodyBytes,
      requestHeaderNames: Object.keys(entry.requestHeaders).sort(),
      responseHeaderNames: Object.keys(entry.responseHeaders).sort(),
      missingReplayInputs
    };
  }

  /** Returns realtime network stream entries (WebSocket/SSE). */
  public getRealtimeNetworkTimeline(range?: PlayerRange): RealtimeNetworkEntry[] {
    return this.query({ range })
      .filter(
        (event) => event.type.startsWith("network.ws.") || event.type === "network.sse.message"
      )
      .map((event) => {
        const payload = asRecord(event.data);
        const frame = asRecord(payload?.frame);
        const protocol: RealtimeNetworkEntry["protocol"] = event.type.startsWith("network.ws.")
          ? "ws"
          : "sse";

        return {
          eventId: event.id,
          eventType: event.type,
          protocol,
          mono: event.mono,
          t: event.t,
          streamId:
            asString(payload?.requestId) ?? asString(payload?.reqId) ?? asString(payload?.streamId),
          direction: readRealtimeDirection(payload),
          phase: asString(payload?.phase),
          url: asString(payload?.url),
          opcode: asNumber(frame?.opcode) ?? asNumber(asRecord(payload?.response)?.opcode),
          payloadLength: asNumber(frame?.payloadLength),
          payloadPreview:
            asString(frame?.payloadPreview) ??
            asString(payload?.data) ??
            asString(asRecord(payload?.response)?.payloadData),
          snapshot: payload
        };
      })
      .sort((left, right) => left.mono - right.mono);
  }

  /** Returns storage timeline entries (cookie/local/session/idb/cache/sw). */
  public getStorageTimeline(range?: PlayerRange): StorageTimelineEntry[] {
    if (isRangeUnbounded(range) && this.allStorageTimelineCache) {
      return this.allStorageTimelineCache;
    }

    const timeline = this.query({ range })
      .filter((event) => STORAGE_EVENT_PREFIXES.some((prefix) => event.type.startsWith(prefix)))
      .map((event) => {
        const payload = asRecord(event.data);

        return {
          eventId: event.id,
          eventType: event.type,
          t: event.t,
          mono: event.mono,
          kind: detectStorageKind(event.type),
          operation: asString(payload?.op),
          hash: asString(payload?.hash) ?? asString(payload?.schemaHash),
          mode: asString(payload?.mode),
          count: asNumber(payload?.count),
          reason: asString(payload?.reason),
          snapshot: payload
        };
      })
      .sort((left, right) => left.mono - right.mono);

    if (isRangeUnbounded(range)) {
      this.allStorageTimelineCache = timeline;
    }

    return timeline;
  }

  /** Returns collected performance artifacts (trace/cpu/heap/vitals/longtask). */
  public getPerformanceArtifacts(range?: PlayerRange): PerformanceArtifactEntry[] {
    if (isRangeUnbounded(range) && this.allPerformanceArtifactsCache) {
      return this.allPerformanceArtifactsCache;
    }

    const artifacts = this.query({ range })
      .filter((event) => event.type.startsWith("perf."))
      .map((event) => {
        const payload = asRecord(event.data);

        return {
          eventId: event.id,
          eventType: event.type,
          t: event.t,
          mono: event.mono,
          kind: detectPerformanceKind(event.type),
          hash:
            asString(payload?.traceHash) ??
            asString(payload?.profileHash) ??
            asString(payload?.snapshotHash) ??
            asString(payload?.contentHash),
          size: asNumber(payload?.size) ?? asNumber(payload?.sampledSize),
          reason: asString(payload?.reason),
          snapshot: payload
        };
      })
      .sort((left, right) => left.mono - right.mono);

    if (isRangeUnbounded(range)) {
      this.allPerformanceArtifactsCache = artifacts;
    }

    return artifacts;
  }

  /** Returns DOM snapshot references ordered by monotonic time. */
  public getDomSnapshots(range?: PlayerRange): DomSnapshotRef[] {
    return this.query({ range })
      .filter((event) => event.type === "dom.snapshot")
      .map((event) => {
        const payload = asRecord(event.data);

        return {
          eventId: event.id,
          mono: event.mono,
          t: event.t,
          snapshotId: asString(payload?.snapshotId),
          contentHash: asString(payload?.contentHash),
          source: asString(payload?.source),
          nodeCount: asNumber(payload?.nodeCount),
          reason: asString(payload?.reason)
        };
      })
      .sort((left, right) => left.mono - right.mono);
  }

  /** Computes sequential diffs across the DOM snapshot timeline. */
  public async getDomDiffTimeline(options: DomDiffTimelineOptions = {}): Promise<DomDiffResult[]> {
    const snapshots = this.getDomSnapshots(options.range);

    if (snapshots.length < 2) {
      return [];
    }

    const start = Math.max(1, snapshots.length - Math.max(1, options.limit ?? snapshots.length));
    const diffs: DomDiffResult[] = [];

    for (let index = start; index < snapshots.length; index += 1) {
      const previous = snapshots[index - 1];
      const current = snapshots[index];

      if (!previous || !current) {
        continue;
      }

      const diff = await this.compareDomSnapshots(previous.eventId, current.eventId);

      if (diff) {
        diffs.push(diff);
      }
    }

    return diffs;
  }

  /** Compares two snapshots from this player by event id. */
  public async compareDomSnapshots(
    previousEventId: string,
    currentEventId: string
  ): Promise<DomDiffResult | null> {
    const previous = this.getDomSnapshots().find((entry) => entry.eventId === previousEventId);
    const current = this.getDomSnapshots().find((entry) => entry.eventId === currentEventId);

    if (!previous || !current) {
      return null;
    }

    const previousPaths = await this.loadDomPaths(previous);
    const currentPaths = await this.loadDomPaths(current);

    return buildDomDiff(previous, current, previousPaths, currentPaths);
  }

  /** Compares latest DOM snapshots across two players. */
  public async compareLatestDomSnapshotWith(
    other: WebBlackboxPlayer
  ): Promise<DomDiffResult | null> {
    const left = this.getDomSnapshots();
    const right = other.getDomSnapshots();
    const previous = left[left.length - 1];
    const current = right[right.length - 1];

    if (!previous || !current) {
      return null;
    }

    const previousPaths = await this.loadDomPaths(previous);
    const currentPaths = await other.loadDomPaths(current);

    return buildDomDiff(previous, current, previousPaths, currentPaths);
  }

  /** Compares two sessions by event/request/error deltas and endpoint regressions. */
  public compareWith(other: WebBlackboxPlayer): PlayerComparison {
    const leftEvents = this.events;
    const rightEvents = other.events;
    const leftCounts = buildTypeCounts(leftEvents);
    const rightCounts = buildTypeCounts(rightEvents);
    const types = new Set([...leftCounts.keys(), ...rightCounts.keys()]);

    const typeDeltas = [...types]
      .map((type) => {
        const left = leftCounts.get(type) ?? 0;
        const right = rightCounts.get(type) ?? 0;

        return {
          type,
          left,
          right,
          delta: right - left
        };
      })
      .sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta));
    const endpointRegressions = buildEndpointRegressions(
      this.getNetworkWaterfall(),
      other.getNetworkWaterfall()
    );

    const leftSessionId = leftEvents[0]?.sid ?? this.archive.manifest.site.origin;
    const rightSessionId = rightEvents[0]?.sid ?? other.archive.manifest.site.origin;

    return {
      leftSessionId,
      rightSessionId,
      leftSid: leftSessionId,
      rightSid: rightSessionId,
      eventDelta: rightEvents.length - leftEvents.length,
      errorDelta: rightEvents.filter(isErrorEvent).length - leftEvents.filter(isErrorEvent).length,
      requestDelta:
        rightEvents.filter((event) => event.type === "network.request").length -
        leftEvents.filter((event) => event.type === "network.request").length,
      durationDeltaMs: computeDuration(rightEvents) - computeDuration(leftEvents),
      typeDeltas,
      endpointRegressions
    };
  }

  /** Compares storage timelines across two sessions. */
  public compareStorageWith(other: WebBlackboxPlayer): StorageComparison {
    const left = this.getStorageTimeline();
    const right = other.getStorageTimeline();

    const kinds: Array<StorageTimelineEntry["kind"]> = [
      "cookie",
      "local",
      "session",
      "idb",
      "cache",
      "sw",
      "unknown"
    ];

    const kindDeltas = kinds.map((kind) => {
      const leftCount = left.filter((entry) => entry.kind === kind).length;
      const rightCount = right.filter((entry) => entry.kind === kind).length;

      return {
        kind,
        left: leftCount,
        right: rightCount,
        delta: rightCount - leftCount
      };
    });

    const leftHashes = new Set(
      left.map((entry) => entry.hash).filter((value): value is string => Boolean(value))
    );
    const rightHashes = new Set(
      right.map((entry) => entry.hash).filter((value): value is string => Boolean(value))
    );

    const hashOnlyLeft = [...leftHashes].filter((hash) => !rightHashes.has(hash)).sort();
    const hashOnlyRight = [...rightHashes].filter((hash) => !leftHashes.has(hash)).sort();

    return {
      leftEvents: left.length,
      rightEvents: right.length,
      kindDeltas,
      hashOnlyLeft,
      hashOnlyRight
    };
  }

  /** Generates a curl replay command for a recorded network request. */
  public generateCurl(reqId: string): string | null {
    const entry = this.getNetworkWaterfall().find((item) => item.reqId === reqId);

    if (!entry) {
      return null;
    }

    const lines = [`curl ${shellQuote(entry.url)} \\`, `  -X ${entry.method.toUpperCase()} \\`];

    for (const [name, value] of Object.entries(entry.requestHeaders)) {
      lines.push(`  -H ${shellQuote(`${name}: ${value}`)} \\`);
    }

    if (entry.requestBodyText) {
      lines.push(`  --data-raw ${shellQuote(entry.requestBodyText)} \\`);
    }

    lines.push("  --compressed");

    return lines.join("\n");
  }

  /** Generates a fetch replay snippet for a recorded network request. */
  public generateFetch(reqId: string): string | null {
    const entry = this.getNetworkWaterfall().find((item) => item.reqId === reqId);

    if (!entry) {
      return null;
    }

    const options: Record<string, unknown> = {
      method: entry.method.toUpperCase(),
      headers: entry.requestHeaders
    };

    if (entry.requestBodyText) {
      options.body = entry.requestBodyText;
    }

    return `await fetch(${JSON.stringify(entry.url)}, ${JSON.stringify(options, null, 2)});`;
  }

  /** Exports a HAR 1.2 document from network events. */
  public exportHar(range?: PlayerRange): string {
    const entries = this.getNetworkWaterfall(range).map((entry) => toHarEntry(entry));
    const started = new Date(this.events[0]?.t ?? Date.now()).toISOString();

    const har = {
      log: {
        version: "1.2",
        creator: {
          name: "WebBlackbox",
          version: "1.0.0"
        },
        pages: [
          {
            startedDateTime: started,
            id: "page_1",
            title: this.archive.manifest.site.title ?? this.archive.manifest.site.origin,
            pageTimings: {
              onContentLoad: -1,
              onLoad: -1
            }
          }
        ],
        entries
      }
    };

    return JSON.stringify(har, null, 2);
  }

  /** Generates a Markdown bug report for the selected range. */
  public generateBugReport(options: BugReportOptions = {}): string {
    const maxItems = Math.max(5, options.maxItems ?? 20);
    const scoped = this.query({ range: options.range });
    const errors = scoped.filter(isErrorEvent).slice(0, maxItems);
    const markers = scoped.filter((event) => event.type === "user.marker").slice(0, maxItems);
    const failedRequests = this.getNetworkWaterfall(options.range)
      .filter((entry) => classifyNetworkOutcome(entry).isFailure)
      .slice(0, maxItems);
    const slowRequests = this.getNetworkWaterfall(options.range)
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, maxItems);
    const replayDiagnostics = this.getReplayDiagnostics({
      range: options.range,
      limit: Math.min(maxItems, 10)
    });

    const heading = options.title ?? "WebBlackbox Bug Report";
    const derived = this.buildDerived(options.range);

    return [
      `# ${heading}`,
      "",
      "## Session",
      `- Origin: ${this.archive.manifest.site.origin}`,
      `- Mode: ${this.archive.manifest.mode}`,
      `- Visible Events: ${scoped.length}`,
      `- Action Spans: ${derived.actionSpans.length}`,
      `- Errors: ${derived.totals.errors}`,
      `- Requests: ${derived.totals.requests}`,
      "",
      "## Markers",
      markers.length === 0
        ? "- None"
        : markers
            .map((event) => `- ${event.id} @ ${event.mono.toFixed(2)}ms ${compactEventText(event)}`)
            .join("\n"),
      "",
      "## Errors",
      errors.length === 0
        ? "- None"
        : errors
            .map((event) => `- ${event.id} @ ${event.mono.toFixed(2)}ms ${compactEventText(event)}`)
            .join("\n"),
      "",
      "## Failed Requests",
      failedRequests.length === 0
        ? "- None"
        : failedRequests
            .map(
              (entry) =>
                `- ${entry.method} ${entry.url} -> ${entry.status ?? "FAILED"} (${entry.durationMs.toFixed(1)}ms)`
            )
            .join("\n"),
      "",
      "## Slow Requests",
      slowRequests.length === 0
        ? "- None"
        : slowRequests
            .map(
              (entry) =>
                `- ${entry.method} ${entry.url} (${entry.durationMs.toFixed(1)}ms${entry.actionId ? `, act=${entry.actionId}` : ""})`
            )
            .join("\n"),
      "",
      "## Replay Diagnostics",
      replayDiagnostics.length === 0
        ? "- None"
        : replayDiagnostics
            .map(
              (entry) =>
                `- ${entry.actId} confidence=${entry.confidence} chain=${entry.causeChain.join(" -> ")}`
            )
            .join("\n")
    ].join("\n");
  }

  /** Generates a GitHub issue template payload from session evidence. */
  public generateGitHubIssueTemplate(options: TeamIssueTemplateOptions = {}): GitHubIssueTemplate {
    const title = options.title ?? `Bug: ${this.archive.manifest.site.origin} regression`;
    const body = this.generateBugReport({
      title: `${title} - WebBlackbox Evidence`,
      range: options.range,
      maxItems: options.maxItems
    });

    return {
      title,
      body,
      labels: options.labels ?? ["bug", "webblackbox"],
      assignees: options.assignees ?? []
    };
  }

  /** Generates a Jira issue payload from session evidence. */
  public generateJiraIssueTemplate(options: TeamIssueTemplateOptions = {}): JiraIssueTemplate {
    const summary = options.title ?? `WebBlackbox: ${this.archive.manifest.site.origin} issue`;
    const description = this.generateBugReport({
      title: `${summary} - WebBlackbox Evidence`,
      range: options.range,
      maxItems: options.maxItems
    });

    return {
      fields: {
        summary,
        description,
        issuetype: {
          name: options.issueType ?? "Bug"
        },
        labels: options.labels ?? ["webblackbox", "flight-recorder"],
        project: options.projectKey
          ? {
              key: options.projectKey
            }
          : undefined,
        priority: options.priority
          ? {
              name: options.priority
            }
          : undefined
      }
    };
  }

  /** Generates a Playwright script from captured navigation and user actions. */
  public generatePlaywrightScript(options: PlaywrightScriptOptions = {}): string {
    const name = options.name ?? "replay-from-webblackbox";
    const maxActions = Math.max(1, options.maxActions ?? 40);
    const includeHarReplay = options.includeHarReplay ?? true;
    const actions = this.query({ range: options.range })
      .filter(
        (event) =>
          event.type.startsWith("user.") || event.type === "nav.commit" || event.type === "nav.hash"
      )
      .slice(0, maxActions);

    const lines = [
      "import { test } from '@playwright/test';",
      "",
      `test('${name}', async ({ browser }) => {`,
      "  const context = await browser.newContext();",
      includeHarReplay
        ? "  await context.routeFromHAR('./session.har', { notFound: 'fallback' });"
        : "  // HAR replay disabled.",
      "  const page = await context.newPage();",
      `  await page.goto(${JSON.stringify(options.startUrl ?? this.archive.manifest.site.origin)});`
    ];

    for (const action of actions) {
      lines.push(...toPlaywrightLines(action));
    }

    lines.push("  await context.close();", "});");

    return lines.join("\n");
  }

  /** Generates a Playwright script with mocked network responses. */
  public async generatePlaywrightMockScript(
    options: PlaywrightMockScriptOptions = {}
  ): Promise<string> {
    const name = options.name ?? "replay-with-mocks";
    const maxActions = Math.max(1, options.maxActions ?? 40);
    const maxMocks = Math.max(1, options.maxMocks ?? 25);
    const actions = this.query({ range: options.range })
      .filter(
        (event) =>
          event.type.startsWith("user.") || event.type === "nav.commit" || event.type === "nav.hash"
      )
      .slice(0, maxActions);

    const mockEntries = this.getNetworkWaterfall(options.range)
      .filter((entry) => Boolean(entry.responseBodyHash) && typeof entry.status === "number")
      .slice(0, maxMocks);

    const lines = [
      "import { test } from '@playwright/test';",
      "",
      `test('${name}', async ({ browser }) => {`,
      "  const context = await browser.newContext();"
    ];

    for (const entry of mockEntries) {
      const body = await this.readMockResponseBody(entry.responseBodyHash);

      if (!body) {
        continue;
      }

      lines.push(
        `  await context.route(${JSON.stringify(entry.url)}, async route => route.fulfill(${JSON.stringify(
          {
            status: entry.status,
            headers: sanitizeMockHeaders(entry.responseHeaders),
            body
          },
          null,
          2
        )}));`
      );
    }

    lines.push(
      "  const page = await context.newPage();",
      `  await page.goto(${JSON.stringify(options.startUrl ?? this.archive.manifest.site.origin)});`
    );

    for (const action of actions) {
      lines.push(...toPlaywrightLines(action));
    }

    lines.push("  await context.close();", "});");

    return lines.join("\n");
  }

  private async loadDomPaths(snapshot: DomSnapshotRef): Promise<Set<string>> {
    if (snapshot.contentHash) {
      const blob = await this.getBlob(snapshot.contentHash);

      if (blob) {
        const text = new TextDecoder().decode(blob.bytes);

        if (blob.mime === "application/json") {
          try {
            const parsed = JSON.parse(text) as unknown;
            const fromCdp = extractCdpDomPaths(parsed);

            if (fromCdp.size > 0) {
              return fromCdp;
            }
          } catch {
            return new Set();
          }
        }

        if (blob.mime === "text/html" || snapshot.source === "html") {
          return extractHtmlPaths(text);
        }
      }
    }

    const event = this.findEventById(snapshot.eventId);
    const payload = asRecord(event?.data);
    const htmlSnippet = asString(payload?.htmlSnippet);

    if (!htmlSnippet) {
      return new Set();
    }

    return extractHtmlPaths(htmlSnippet);
  }

  private async readMockResponseBody(hash?: string): Promise<string | null> {
    if (!hash) {
      return null;
    }

    const blob = await this.getBlob(hash);

    if (!blob) {
      return null;
    }

    const text = new TextDecoder().decode(blob.bytes);

    if (text.trim().length === 0) {
      return null;
    }

    return text;
  }

  private async decryptArchiveFile(path: string, bytes: Uint8Array): Promise<Uint8Array> {
    const encryptedFile = this.encryptedFiles[path];

    if (!encryptedFile) {
      return bytes;
    }

    if (!this.archiveKey) {
      throw new Error("Archive is encrypted. Missing decryption key.");
    }

    try {
      return decryptBytes(bytes, this.archiveKey, fromBase64(encryptedFile.ivBase64));
    } catch {
      throw new Error("Unable to decrypt archive content. The passphrase may be invalid.");
    }
  }
}

/** Returns the default pre-open player status. */
export function getDefaultPlayerStatus(): PlayerStatus {
  return "idle";
}

type MutableNetworkBucket = {
  reqId: string;
  recordedRequestId?: string;
  redirects?: NetworkWaterfallEntry["redirects"];
  events: WebBlackboxEvent[];
  request?: WebBlackboxEvent;
  response?: WebBlackboxEvent;
  finished?: WebBlackboxEvent;
  failed?: WebBlackboxEvent;
  body?: WebBlackboxEvent;
  startMono: number;
  endMono: number;
  startWallTime: number;
  endWallTime: number;
  actionId?: string;
};

// A missing frame/session is compatible with one known origin. Once different origins
// share a wire ID, only attach partially scoped events when they have a single match.
function networkScopeGroups(events: WebBlackboxEvent[]): Map<string, WebBlackboxEvent[]> | null {
  const fields = (["sid", "tab", "cdp", "tgt", "frame"] as const).filter((field) => {
    let first: string | number | undefined;
    for (const event of events) {
      const value = event[field];
      if (value === undefined) continue;
      if (first !== undefined && first !== value) return true;
      first = value;
    }
    return false;
  });
  if (!fields.length) return null;
  const scopes = new Map<string, WebBlackboxEvent>();
  const scopeKey = (event: WebBlackboxEvent) =>
    JSON.stringify(fields.map((field) => [field, event[field]]));
  for (const event of events) scopes.set(scopeKey(event), event);
  const owners = new Map<string, string>();
  for (const [key, sample] of scopes) {
    if (fields.every((f) => sample[f] !== undefined)) continue;
    const matches = [...scopes].filter(
      ([other, candidate]) =>
        other !== key &&
        fields.every(
          (f) =>
            candidate[f] !== undefined && (sample[f] === undefined || sample[f] === candidate[f])
        )
    );
    if (matches.length === 1) owners.set(key, matches[0]![0]);
  }
  const groups = new Map<string, WebBlackboxEvent[]>();
  for (const event of events) {
    const key = scopeKey(event);
    const owner = owners.get(key) ?? key;
    const group = groups.get(owner);
    if (group) group.push(event);
    else groups.set(owner, [event]);
  }
  return groups;
}

function indexNetworkScopes(events: WebBlackboxEvent[]) {
  const byKey = new Map<string, { raw: string; events: Set<string> }>();
  const byEvent = new Map<string, string>();
  const requests = new Map<string, WebBlackboxEvent[]>();
  for (const event of events) {
    const id = extractRequestId(event);
    if (!id) continue;
    const group = requests.get(id);
    if (group) group.push(event);
    else requests.set(id, [event]);
  }
  for (const [id, group] of requests) {
    const scopes = group.length > 1 ? networkScopeGroups(group) : null;
    if (!scopes) continue;
    for (const [origin, scoped] of scopes) {
      let key = "wb-scope:" + JSON.stringify([id, origin]);
      while (requests.has(key)) key = "wb-scope:" + key;
      const eventIds = new Set(scoped.map((event) => event.id));
      byKey.set(key, { raw: id, events: eventIds });
      for (const eventId of eventIds) byEvent.set(eventId, key);
    }
  }
  return { byKey, byEvent };
}

function buildNetworkBucket(reqId: string, events: WebBlackboxEvent[]): MutableNetworkBucket {
  if (events.some((event, index) => index > 0 && event.mono < events[index - 1]!.mono)) {
    events.sort(compareEventsByMono);
  }
  const first = events[0]!;
  const bucket: MutableNetworkBucket = {
    reqId,
    events,
    startMono: first.mono,
    endMono: first.mono,
    startWallTime: first.t,
    endWallTime: first.t
  };
  for (const event of events) {
    bucket.startMono = Math.min(bucket.startMono, event.mono);
    bucket.endMono = Math.max(bucket.endMono, event.mono);
    bucket.startWallTime = Math.min(bucket.startWallTime, event.t);
    bucket.endWallTime = Math.max(bucket.endWallTime, event.t);

    if (!bucket.actionId && event.ref?.act) {
      bucket.actionId = event.ref.act;
    }

    if (event.type === "network.request") {
      if (!bucket.request) {
        bucket.request = event;
      } else {
        const redirect = asRecord(asRecord(event.data)?.redirectResponse);
        const status = asNumber(redirect?.status);
        const url = asString(redirect?.url);
        const previousUrl =
          asString(asRecord(asRecord(bucket.request.data)?.request)?.url) ??
          asString(asRecord(bucket.request.data)?.url);
        if (
          status !== undefined &&
          [301, 302, 303, 307, 308].includes(status) &&
          (!url || !previousUrl || url === previousUrl)
        ) {
          (bucket.redirects ??= []).push({
            requestEventId: bucket.request.id,
            nextRequestEventId: event.id,
            url: url ?? previousUrl,
            status
          });
          bucket.request = event;
          bucket.response = bucket.finished = bucket.failed = bucket.body = undefined;
        }
      }
    }

    if (event.type === "network.response") {
      bucket.response = event;
    }

    if (event.type === "network.finished") {
      bucket.finished = event;
    }

    if (event.type === "network.failed") {
      bucket.failed = event;
    }

    if (event.type === "network.body") {
      bucket.body = event;
    }
  }
  return bucket;
}

function toNetworkEntry(bucket: MutableNetworkBucket): NetworkWaterfallEntry {
  const requestPayload = asRecord(bucket.request?.data);
  const responsePayload = asRecord(bucket.response?.data);
  const finishedPayload = asRecord(bucket.finished?.data);
  const failedPayload = asRecord(bucket.failed?.data);
  const bodyPayload = asRecord(bucket.body?.data);

  const requestObject = asRecord(requestPayload?.request);
  const responseObject = asRecord(responsePayload?.response);

  const method =
    asString(requestObject?.method) ??
    asString(requestPayload?.method) ??
    asString(responsePayload?.method) ??
    "GET";
  const url =
    asString(requestObject?.url) ??
    asString(requestPayload?.url) ??
    asString(responseObject?.url) ??
    asString(responsePayload?.url) ??
    "unknown://request";

  const status = asNumber(responseObject?.status) ?? asNumber(responsePayload?.status);
  const statusText = asString(responseObject?.statusText) ?? asString(responsePayload?.statusText);
  const mimeType = asString(responseObject?.mimeType) ?? asString(responsePayload?.mimeType);
  const encodedDataLength =
    asNumber(responseObject?.encodedDataLength) ??
    asNumber(responsePayload?.encodedDataLength) ??
    asNumber(finishedPayload?.encodedDataLength);

  const requestHeaders = normalizeHeaders(requestObject?.headers ?? requestPayload?.headers);
  const responseHeaders = normalizeHeaders(responseObject?.headers ?? responsePayload?.headers);

  const requestBodyText =
    asString(requestObject?.postData) ??
    asString(requestPayload?.postData) ??
    asString(requestPayload?.body) ??
    undefined;

  const durationFromPayload =
    asNumber(responsePayload?.duration) ??
    asNumber(finishedPayload?.duration) ??
    asNumber(failedPayload?.duration);

  const durationMs = Math.max(0, durationFromPayload ?? bucket.endMono - bucket.startMono);

  return {
    reqId: bucket.reqId,
    ...(bucket.recordedRequestId && { recordedRequestId: bucket.recordedRequestId }),
    ...(bucket.redirects && { redirects: bucket.redirects }),
    url,
    method,
    status,
    statusText,
    mimeType,
    startMono: bucket.startMono,
    endMono: bucket.endMono,
    durationMs,
    startWallTime: bucket.startWallTime,
    endWallTime: bucket.endWallTime,
    failed: Boolean(bucket.failed),
    errorText: asString(failedPayload?.errorText) ?? asString(failedPayload?.message),
    actionId: bucket.actionId,
    encodedDataLength,
    requestHeaders,
    responseHeaders,
    requestBodyText,
    responseBodyHash: asString(bodyPayload?.contentHash),
    responseBodySize: asNumber(bodyPayload?.size) ?? asNumber(bodyPayload?.sampledSize),
    eventIds: bucket.events.map((event) => event.id)
  };
}

function detectStorageKind(type: WebBlackboxEventType): StorageTimelineEntry["kind"] {
  if (type.startsWith("storage.cookie.")) {
    return "cookie";
  }

  if (type.startsWith("storage.local.")) {
    return "local";
  }

  if (type.startsWith("storage.session.")) {
    return "session";
  }

  if (type.startsWith("storage.idb.")) {
    return "idb";
  }

  if (type.startsWith("storage.cache.")) {
    return "cache";
  }

  if (type.startsWith("storage.sw.")) {
    return "sw";
  }

  return "unknown";
}

function detectPerformanceKind(type: WebBlackboxEventType): PerformanceArtifactEntry["kind"] {
  if (type === "perf.trace") {
    return "trace";
  }

  if (type === "perf.cpu.profile") {
    return "cpu";
  }

  if (type === "perf.heap.snapshot") {
    return "heap";
  }

  if (type === "perf.longtask") {
    return "longtask";
  }

  if (type === "perf.vitals") {
    return "vitals";
  }

  return "other";
}

function readRealtimeDirection(
  payload: Record<string, unknown> | null
): RealtimeNetworkEntry["direction"] {
  const explicitDirection = asString(payload?.direction);

  if (explicitDirection === "sent" || explicitDirection === "received") {
    return explicitDirection;
  }

  return explicitDirection ? "unknown" : undefined;
}

function buildTypeCounts(events: WebBlackboxEvent[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const event of events) {
    counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  }

  return counts;
}

function computeDuration(events: WebBlackboxEvent[]): number {
  if (events.length === 0) {
    return 0;
  }

  const sorted = [...events].sort((left, right) => left.mono - right.mono);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];

  if (!first || !last) {
    return 0;
  }

  return Math.max(0, last.mono - first.mono);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function readEventMessage(event: WebBlackboxEvent): string | null {
  const payload = asRecord(event.data);
  const message =
    asString(payload?.message) ??
    asString(payload?.text) ??
    asString(payload?.errorText) ??
    asString(payload?.reason);

  return message ? compactText(message, 300) : null;
}

function compactText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars)}...`;
}

function compareEventsByMono(left: WebBlackboxEvent, right: WebBlackboxEvent): number {
  return left.mono - right.mono || left.id.localeCompare(right.id);
}

function isErrorEvent(event: WebBlackboxEvent): boolean {
  return event.type.startsWith("error.") || event.lvl === "error";
}

function findActionErrors(
  span: ActionSpan,
  errorEvents: WebBlackboxEvent[],
  lookaheadMs: number,
  limit: number
): ActionTimelineEntry["errors"] {
  const errors: ActionTimelineEntry["errors"] = [];
  const endMono = span.endMono + lookaheadMs;

  for (
    let index = lowerBoundEventMono(errorEvents, span.startMono);
    index < errorEvents.length;
    index += 1
  ) {
    const event = errorEvents[index];

    if (!event) {
      continue;
    }

    if (event.mono > endMono || errors.length >= limit) {
      break;
    }

    errors.push({
      eventId: event.id,
      type: event.type,
      mono: event.mono,
      message: readEventMessage(event)
    });
  }

  return errors;
}

function findActionScreenshot(
  span: ActionSpan,
  screenshots: WebBlackboxEvent[],
  lookaheadMs: number
): ActionTimelineEntry["screenshot"] {
  const firstInSpan = lowerBoundEventMono(screenshots, span.startMono);
  const firstAfterSpan = upperBoundEventMono(screenshots, span.endMono);
  const inSpan = firstAfterSpan > firstInSpan ? screenshots[firstAfterSpan - 1] : undefined;
  const afterSpan = screenshots[firstAfterSpan];
  const chosen =
    inSpan ?? (afterSpan && afterSpan.mono <= span.endMono + lookaheadMs ? afterSpan : undefined);

  if (!chosen) {
    return null;
  }

  const payload = asRecord(chosen.data);
  return {
    eventId: chosen.id,
    mono: chosen.mono,
    shotId: asString(payload?.shotId) ?? null,
    reason: asString(payload?.reason) ?? null,
    format: asString(payload?.format) ?? null,
    size: asNumber(payload?.size) ?? null
  };
}

function lowerBoundEventMono(events: WebBlackboxEvent[], mono: number): number {
  let low = 0;
  let high = events.length;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);

    if ((events[mid]?.mono ?? Number.POSITIVE_INFINITY) < mono) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  return low;
}

function upperBoundEventMono(events: WebBlackboxEvent[], mono: number): number {
  let low = 0;
  let high = events.length;

  while (low < high) {
    const mid = Math.floor((low + high) / 2);

    if ((events[mid]?.mono ?? Number.POSITIVE_INFINITY) <= mono) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }

  return low;
}

function buildEndpointRegressions(
  leftEntries: NetworkWaterfallEntry[],
  rightEntries: NetworkWaterfallEntry[]
): PlayerComparison["endpointRegressions"] {
  const leftStats = buildEndpointStats(leftEntries);
  const rightStats = buildEndpointStats(rightEntries);
  const keys = new Set([...leftStats.keys(), ...rightStats.keys()]);
  const regressions: PlayerComparison["endpointRegressions"] = [];

  for (const key of keys) {
    const left = leftStats.get(key) ?? emptyEndpointStatFromKey(key);
    const right = rightStats.get(key) ?? emptyEndpointStatFromKey(key);
    const leftFailureRate = roundTo(left.count > 0 ? left.failed / left.count : 0, 4);
    const rightFailureRate = roundTo(right.count > 0 ? right.failed / right.count : 0, 4);
    const leftP95DurationMs = roundTo(percentile(left.durations, 95), 2);
    const rightP95DurationMs = roundTo(percentile(right.durations, 95), 2);
    const countDelta = right.count - left.count;
    const failedDelta = right.failed - left.failed;
    const failureRateDelta = roundTo(rightFailureRate - leftFailureRate, 4);
    const p95DurationDeltaMs = roundTo(rightP95DurationMs - leftP95DurationMs, 2);

    if (
      countDelta === 0 &&
      failedDelta === 0 &&
      failureRateDelta === 0 &&
      p95DurationDeltaMs === 0
    ) {
      continue;
    }

    regressions.push({
      endpoint: left.endpoint,
      method: left.method,
      leftCount: left.count,
      rightCount: right.count,
      countDelta,
      leftFailed: left.failed,
      rightFailed: right.failed,
      failedDelta,
      leftFailureRate,
      rightFailureRate,
      failureRateDelta,
      leftP95DurationMs,
      rightP95DurationMs,
      p95DurationDeltaMs
    });
  }

  return regressions.sort(
    (left, right) =>
      Math.abs(right.failureRateDelta) - Math.abs(left.failureRateDelta) ||
      Math.abs(right.p95DurationDeltaMs) - Math.abs(left.p95DurationDeltaMs) ||
      Math.abs(right.countDelta) - Math.abs(left.countDelta) ||
      left.method.localeCompare(right.method) ||
      left.endpoint.localeCompare(right.endpoint)
  );
}

type EndpointStat = {
  endpoint: string;
  method: string;
  count: number;
  failed: number;
  durations: number[];
};

function buildEndpointStats(entries: NetworkWaterfallEntry[]): Map<string, EndpointStat> {
  const stats = new Map<string, EndpointStat>();

  for (const entry of entries) {
    const key = toEndpointKey(entry.method, entry.url);
    const current = stats.get(key);

    if (!current) {
      stats.set(key, {
        endpoint: normalizeEndpoint(entry.url),
        method: entry.method.toUpperCase(),
        count: 1,
        failed: classifyNetworkOutcome(entry).isFailure ? 1 : 0,
        durations: [entry.durationMs]
      });
      continue;
    }

    current.count += 1;
    current.failed += classifyNetworkOutcome(entry).isFailure ? 1 : 0;
    current.durations.push(entry.durationMs);
  }

  return stats;
}

function emptyEndpointStatFromKey(key: string): EndpointStat {
  const [method = "GET", ...rest] = key.split(" ");
  return {
    endpoint: rest.join(" "),
    method,
    count: 0,
    failed: 0,
    durations: []
  };
}

function toEndpointKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${normalizeEndpoint(url)}`;
}

function normalizeEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const queryIndex = url.indexOf("?");
    return queryIndex >= 0 ? url.slice(0, queryIndex) : url;
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

function roundTo(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function compactEventText(event: WebBlackboxEvent): string {
  const payload = asRecord(event.data);
  const message =
    asString(payload?.message) ??
    asString(payload?.text) ??
    asString(payload?.url) ??
    asString(payload?.reason) ??
    asString(payload?.op);

  if (message) {
    return message;
  }

  const text = JSON.stringify(event.data);
  return text.length > 140 ? `${text.slice(0, 140)}...` : text;
}

function toPlaywrightLines(event: WebBlackboxEvent): string[] {
  if (event.type === "nav.commit") {
    const payload = asRecord(event.data);
    const url = asString(payload?.url);
    return url ? [`  await page.goto(${JSON.stringify(url)});`] : [];
  }

  if (event.type === "nav.hash") {
    const payload = asRecord(event.data);
    const url = asString(payload?.url);
    return url ? [`  await page.goto(${JSON.stringify(url)});`] : [];
  }

  if (event.type === "user.click" || event.type === "user.dblclick") {
    const selector = readSelector(event);

    if (!selector) {
      return [`  // ${event.type} skipped (no selector)`];
    }

    const method = event.type === "user.dblclick" ? "dblclick" : "click";
    return [`  await page.${method}(${JSON.stringify(selector)});`];
  }

  if (event.type === "user.input") {
    const selector = readSelector(event);
    const payload = asRecord(event.data);
    const value = asString(payload?.value);

    if (!selector) {
      return [`  // input skipped (no selector)`];
    }

    if (!value || value === "[MASKED]") {
      return [`  // input on ${selector} was masked in capture`];
    }

    return [`  await page.fill(${JSON.stringify(selector)}, ${JSON.stringify(value)});`];
  }

  if (event.type === "user.scroll") {
    const payload = asRecord(event.data);
    const x = asNumber(payload?.scrollX) ?? 0;
    const y = asNumber(payload?.scrollY) ?? 0;

    return [`  await page.evaluate(([x, y]) => window.scrollTo(x, y), [${x}, ${y}] as const);`];
  }

  if (event.type === "user.keydown") {
    const payload = asRecord(event.data);
    const key = asString(payload?.key);

    if (!key) {
      return [];
    }

    return [`  await page.keyboard.press(${JSON.stringify(key)});`];
  }

  if (event.type === "user.marker") {
    return ["  // Marker captured during session"];
  }

  return [];
}

function readSelector(event: WebBlackboxEvent): string | null {
  const payload = asRecord(event.data);
  const target = asRecord(payload?.target);
  const selector = asString(target?.selector);

  if (!selector || selector === "unknown") {
    return null;
  }

  return selector;
}

function toHarEntry(entry: NetworkWaterfallEntry): Record<string, unknown> {
  const queryString = parseQueryString(entry.url);
  const requestCookies = parseCookieHeader(entry.requestHeaders.cookie);
  const responseCookies = parseSetCookieHeader(entry.responseHeaders["set-cookie"]);

  const postData = entry.requestBodyText
    ? {
        mimeType: entry.requestHeaders["content-type"] ?? "application/octet-stream",
        text: entry.requestBodyText
      }
    : undefined;

  return {
    pageref: "page_1",
    startedDateTime: new Date(entry.startWallTime).toISOString(),
    time: entry.durationMs,
    request: {
      method: entry.method.toUpperCase(),
      url: entry.url,
      httpVersion: "HTTP/1.1",
      cookies: requestCookies,
      headers: headersToHarArray(entry.requestHeaders),
      queryString,
      postData,
      headersSize: -1,
      bodySize: entry.requestBodyText?.length ?? -1
    },
    response: {
      status: entry.status ?? 0,
      statusText: entry.statusText ?? "",
      httpVersion: "HTTP/1.1",
      cookies: responseCookies,
      headers: headersToHarArray(entry.responseHeaders),
      content: {
        size: entry.responseBodySize ?? entry.encodedDataLength ?? 0,
        mimeType: entry.mimeType ?? "application/octet-stream"
      },
      redirectURL: entry.responseHeaders.location ?? "",
      headersSize: -1,
      bodySize: entry.responseBodySize ?? -1
    },
    cache: {},
    timings: {
      blocked: -1,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: 0,
      wait: entry.durationMs,
      receive: 0
    }
  };
}

function buildDomDiff(
  previous: DomSnapshotRef,
  current: DomSnapshotRef,
  previousPaths: Set<string>,
  currentPaths: Set<string>
): DomDiffResult {
  const addedPaths = [...currentPaths].filter((path) => !previousPaths.has(path)).sort();
  const removedPaths = [...previousPaths].filter((path) => !currentPaths.has(path)).sort();
  const changedPaths = deriveChangedPaths(addedPaths, removedPaths);

  return {
    previous,
    current,
    addedPaths,
    removedPaths,
    changedPaths,
    summary: {
      added: addedPaths.length,
      removed: removedPaths.length,
      changed: changedPaths.length
    }
  };
}

function deriveChangedPaths(addedPaths: string[], removedPaths: string[]): string[] {
  const removedParents = new Set(removedPaths.map((path) => parentPath(path)).filter(Boolean));

  return addedPaths
    .filter((path) => {
      const parent = parentPath(path);
      return Boolean(parent) && removedParents.has(parent);
    })
    .sort();
}

function parentPath(path: string): string | null {
  const index = path.lastIndexOf("/");

  if (index <= 0) {
    return null;
  }

  return path.slice(0, index);
}

function extractCdpDomPaths(snapshot: unknown): Set<string> {
  const root = asRecord(snapshot);
  const strings = Array.isArray(root?.strings) ? root.strings : [];
  const documents = Array.isArray(root?.documents) ? root.documents : [];
  const firstDocument = asRecord(documents[0]);
  const nodes = asRecord(firstDocument?.nodes);
  const parentIndex = Array.isArray(nodes?.parentIndex) ? nodes.parentIndex : [];
  const nodeName = Array.isArray(nodes?.nodeName) ? nodes.nodeName : [];

  if (parentIndex.length === 0 || nodeName.length === 0) {
    return new Set();
  }

  const names = nodeName.map((nameIndex) => {
    if (typeof nameIndex !== "number" || !Number.isInteger(nameIndex)) {
      return "UNKNOWN";
    }

    return normalizeNodeName(strings[nameIndex]);
  });

  const childrenByParent = new Map<number, number[]>();

  for (let index = 0; index < parentIndex.length; index += 1) {
    const parent = parentIndex[index];

    if (typeof parent !== "number" || parent < 0) {
      continue;
    }

    const children = childrenByParent.get(parent) ?? [];
    children.push(index);
    childrenByParent.set(parent, children);
  }

  const paths = new Set<string>();
  const roots = parentIndex
    .map((parent, index) => ({ parent, index }))
    .filter((item) => typeof item.parent !== "number" || item.parent < 0)
    .map((item) => item.index);

  const stack: Array<{ index: number; path: string }> = [];

  for (const rootIndex of roots) {
    const rootName = names[rootIndex] ?? "UNKNOWN";

    if (rootName === "#DOCUMENT") {
      const children = childrenByParent.get(rootIndex) ?? [];

      for (const child of children) {
        stack.push({
          index: child,
          path: `/${names[child] ?? "UNKNOWN"}[1]`
        });
      }
      continue;
    }

    stack.push({
      index: rootIndex,
      path: `/${rootName}[1]`
    });
  }

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    paths.add(current.path);
    const children = childrenByParent.get(current.index) ?? [];
    const siblingCounts = new Map<string, number>();

    for (const childIndex of children) {
      const childName = names[childIndex] ?? "UNKNOWN";
      const nextCount = (siblingCounts.get(childName) ?? 0) + 1;
      siblingCounts.set(childName, nextCount);
      stack.push({
        index: childIndex,
        path: `${current.path}/${childName}[${nextCount}]`
      });
    }
  }

  return paths;
}

function extractHtmlPaths(htmlSnippet: string): Set<string> {
  const tokenRegex = /<\/?([a-zA-Z0-9:-]+)(?:\s[^>]*)?>/g;
  const stack: string[] = [];
  const siblingCounts: number[] = [];
  const paths = new Set<string>();
  let match = tokenRegex.exec(htmlSnippet);

  while (match) {
    const rawTag = match[0] ?? "";
    const tag = normalizeNodeName(match[1]);
    const isClosing = rawTag.startsWith("</");
    const isSelfClosing = rawTag.endsWith("/>");

    if (isClosing) {
      stack.pop();
      siblingCounts.pop();
      match = tokenRegex.exec(htmlSnippet);
      continue;
    }

    const parentIndex = siblingCounts.length - 1;
    const nextIndex = parentIndex >= 0 ? (siblingCounts[parentIndex] ?? 0) + 1 : 1;

    if (parentIndex >= 0) {
      siblingCounts[parentIndex] = nextIndex;
    }

    const path = `${stack.join("")}/${tag}[${nextIndex}]`;
    paths.add(path);

    if (!isSelfClosing) {
      stack.push(`/${tag}[${nextIndex}]`);
      siblingCounts.push(0);
    }

    match = tokenRegex.exec(htmlSnippet);
  }

  return paths;
}

function normalizeNodeName(value: unknown): string {
  const raw = asString(value)?.trim();

  if (!raw) {
    return "UNKNOWN";
  }

  if (raw.startsWith("#")) {
    return raw.toUpperCase();
  }

  return raw.toUpperCase();
}

function headersToHarArray(
  headers: Record<string, string>
): Array<{ name: string; value: string }> {
  return Object.entries(headers).map(([name, value]) => ({ name, value }));
}

function parseQueryString(urlValue: string): Array<{ name: string; value: string }> {
  try {
    const url = new URL(urlValue);
    return [...url.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function parseCookieHeader(
  headerValue: string | undefined
): Array<{ name: string; value: string }> {
  if (!headerValue) {
    return [];
  }

  return headerValue
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [name, ...rest] = part.split("=");
      return {
        name: name?.trim() ?? "",
        value: rest.join("=").trim()
      };
    })
    .filter((cookie) => cookie.name.length > 0);
}

function parseSetCookieHeader(
  headerValue: string | undefined
): Array<{ name: string; value: string }> {
  if (!headerValue) {
    return [];
  }

  const first = headerValue.split(";")[0];

  if (!first) {
    return [];
  }

  const [name, ...rest] = first.split("=");

  if (!name) {
    return [];
  }

  return [
    {
      name: name.trim(),
      value: rest.join("=").trim()
    }
  ];
}

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (Array.isArray(raw)) {
    const entries: Array<[string, string]> = [];

    for (const item of raw) {
      const row = asRecord(item);
      const name = asString(row?.name);
      const value = asString(row?.value);

      if (!name || value === undefined) {
        continue;
      }

      entries.push([name.toLowerCase(), value]);
    }

    return Object.fromEntries(entries);
  }

  const record = asRecord(raw);

  if (!record) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(record)
      .map(([name, value]) => [name.toLowerCase(), asString(value)])
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

function sanitizeMockHeaders(headers: Record<string, string>): Record<string, string> {
  const excluded = new Set([
    "set-cookie",
    "content-encoding",
    "content-length",
    "transfer-encoding",
    "connection"
  ]);

  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !excluded.has(name.toLowerCase()))
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);

    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

function byteLengthUtf8(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function describeRedactionStrategy(profile: ExportManifest["redactionProfile"]): string[] {
  const strategy = [
    `Redacts ${profile.redactHeaders.length} sensitive HTTP header names before archive export.`,
    `Masks ${profile.redactCookieNames.length} configured cookie names in cookie headers and snapshots.`,
    `Scans payload keys/text for ${profile.redactBodyPatterns.length} sensitive body patterns.`,
    `Blocks ${profile.blockedSelectors.length} configured DOM selectors from captured text/value payloads.`
  ];

  strategy.push(
    profile.hashSensitiveValues
      ? "Hashes sensitive string values so correlation remains possible without exposing raw secrets."
      : "Replaces sensitive values with fixed redaction markers."
  );

  return strategy;
}

function countPrivacySignals(
  events: WebBlackboxEvent[],
  sensitivePatterns: string[]
): PrivacyProtectionReport["detected"] {
  let redactedMarkers = 0;
  let hashedSensitiveValues = 0;
  let sensitiveKeyMentions = 0;
  const normalizedPatterns = sensitivePatterns
    .map((pattern) => pattern.trim().toLowerCase())
    .filter(Boolean);

  for (const event of events) {
    const serialized = safeStringify(event.data);
    redactedMarkers += countMatches(serialized, /\[(?:REDACTED|redacted(?:-[a-z]+)?)\]/g);
    hashedSensitiveValues += countMatches(serialized, /\b[a-f0-9]{64}\b/g);
    const lowered = serialized.toLowerCase();

    for (const pattern of normalizedPatterns) {
      if (lowered.includes(pattern)) {
        sensitiveKeyMentions += 1;
      }
    }
  }

  return {
    redactedMarkers,
    hashedSensitiveValues,
    sensitiveKeyMentions
  };
}

function countMatches(value: string, pattern: RegExp): number {
  return value.match(pattern)?.length ?? 0;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

function collectSensitivePreviewMatches(
  event: WebBlackboxEvent,
  sensitivePatterns: string[]
): SensitiveDataPreview["samples"] {
  const serialized = safeStringify(event.data);
  const matches: SensitiveDataPreview["samples"] = [];
  const addMatch = (reason: SensitiveDataPreview["samples"][number]["reason"], snippet: string) => {
    matches.push({
      eventId: event.id,
      type: event.type,
      mono: event.mono,
      reason,
      snippet: compactSensitiveSnippet(snippet)
    });
  };

  for (const match of serialized.matchAll(/\[(?:REDACTED|redacted(?:-[a-z]+)?)\]/g)) {
    addMatch("redacted-marker", match[0]);
  }

  for (const match of serialized.matchAll(/\b[a-f0-9]{64}\b/g)) {
    addMatch("hashed-value", match[0]);
  }

  const lowered = serialized.toLowerCase();
  for (const pattern of sensitivePatterns) {
    const normalized = pattern.trim().toLowerCase();
    if (normalized && lowered.includes(normalized)) {
      addMatch("sensitive-pattern", normalized);
    }
  }

  return matches;
}

function compactSensitiveSnippet(value: string): string {
  if (/^[a-f0-9]{64}$/i.test(value)) {
    return `${value.slice(0, 8)}…${value.slice(-6)}`;
  }

  return value.length <= 80 ? value : `${value.slice(0, 77)}...`;
}

function buildReplayCauseChain(
  action: ActionTimelineEntry,
  diffs: ReplayDiagnosticEntry["requestResponseDiffs"],
  errorMessages: string[]
): string[] {
  const chain = [`trigger:${action.triggerType ?? "unknown"}:${action.triggerEventId}`];

  for (const diff of diffs) {
    const status = diff.failed ? "failed" : (diff.capturedStatus ?? "pending");
    const bodyState = diff.hasResponseBody ? "response-body" : "no-response-body";
    chain.push(`request:${diff.method}:${status}:${bodyState}:${diff.reqId}`);
  }

  for (const message of errorMessages.slice(0, 3)) {
    chain.push(`error:${message}`);
  }

  if (action.screenshot) {
    chain.push(`screenshot:${action.screenshot.eventId}`);
  }

  return chain;
}

function resolveReplayConfidence(
  action: ActionTimelineEntry,
  diffs: ReplayDiagnosticEntry["requestResponseDiffs"]
): ReplayDiagnosticEntry["confidence"] {
  const hasEvidence = diffs.length > 0 || action.errors.length > 0 || Boolean(action.screenshot);
  const hasRichNetwork = diffs.some((diff) => diff.hasResponseBody || diff.hasRequestBody);

  if (action.screenshot && (hasRichNetwork || action.errors.length > 0)) {
    return "high";
  }

  if (hasEvidence) {
    return "medium";
  }

  return "low";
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
    throw new Error("Archive is encrypted. Provide a passphrase to open it.");
  }

  return deriveArchiveKey(
    passphrase,
    fromBase64(encryption.kdf.saltBase64),
    encryption.kdf.iterations
  );
}

async function readEventChunkSources(
  zip: JSZip,
  archiveKey: CryptoKey | null,
  encryptedFiles: Record<string, ArchiveEncryptedFileMeta>,
  options: {
    range?: PlayerRange;
    timeIndex?: ChunkTimeIndexEntry[];
    defaultCodec?: ChunkCodec;
    limits?: ArchiveDecompressionLimits;
  } = {},
  integrity?: HashesManifest
): Promise<EventChunkSource[]> {
  const descriptors = buildEventChunkDescriptors(zip, options);
  const chunks: EventChunkSource[] = [];
  const limits = options.limits ?? resolveArchiveDecompressionLimits();
  // Chunk codecs are a second compression layer under the zip one, so decoded
  // chunks get their own share of the same budget.
  let decodeBudget = limits.maxTotalBytes;

  for (const descriptor of descriptors) {
    const { path } = descriptor;
    const file = zip.file(path);

    if (!file) {
      continue;
    }

    const rawBytes = await readArchiveEntryBytes(path, file);

    if (integrity) {
      await assertArchiveFileIntegrity(zip, integrity, path, rawBytes);
    }

    const decrypted = await decryptArchiveBytes(path, rawBytes, archiveKey, encryptedFiles);
    const bytes = await decodeChunkBytes(
      decrypted,
      descriptor.codec,
      Math.min(limits.maxEntryBytes, decodeBudget)
    );

    decodeBudget -= bytes.byteLength;

    if (decodeBudget < 0) {
      throw new ArchiveDecompressionLimitError(
        `Archive event chunks decode to more than the ${limits.maxTotalBytes} byte limit.`
      );
    }

    const chunk = {
      chunkId: descriptor.chunkId,
      path,
      seq: descriptor.seq,
      monoStart: descriptor.monoStart,
      monoEnd: descriptor.monoEnd,
      bytes
    };
    if (options.range && !Number.isFinite(chunk.monoStart)) {
      Object.assign(chunk, eventTimeBounds(parseChunkEvents(chunk)));
      if (!chunkSourceIntersectsRange(chunk, options.range)) continue;
    }
    chunks.push(chunk);
  }

  return chunks.sort((left, right) => left.seq - right.seq);
}

function buildEventChunkDescriptors(
  zip: JSZip,
  options: {
    range?: PlayerRange;
    timeIndex?: ChunkTimeIndexEntry[];
    defaultCodec?: ChunkCodec;
  }
): EventChunkDescriptor[] {
  const { range, timeIndex } = options;
  const defaultCodec = options.defaultCodec ?? "none";

  if (Array.isArray(timeIndex) && timeIndex.length > 0) {
    return timeIndex
      .map((entry) => {
        const known = entry.bounds === "extrema" || entry.eventCount <= 2;
        return {
          chunkId: entry.chunkId,
          path: `events/${entry.chunkId}.ndjson`,
          seq: entry.seq,
          monoStart: known ? Math.min(entry.monoStart, entry.monoEnd) : -Infinity,
          monoEnd: known ? Math.max(entry.monoStart, entry.monoEnd) : Infinity,
          codec: entry.codec
        };
      })
      .filter((entry) => !range || chunkSourceIntersectsRange(entry, range))
      .sort((left, right) => left.seq - right.seq);
  }

  return Object.keys(zip.files)
    .filter((path) => path.startsWith("events/") && path.endsWith(".ndjson"))
    .sort()
    .map((path, index) => ({
      chunkId: parseChunkIdFromPath(path) ?? `chunk-${String(index + 1).padStart(6, "0")}`,
      path,
      seq: index + 1,
      monoStart: Number.NEGATIVE_INFINITY,
      monoEnd: Number.POSITIVE_INFINITY,
      codec: defaultCodec
    }));
}

function parseChunkEvents(chunk: EventChunkSource): WebBlackboxEvent[] {
  const content = new TextDecoder().decode(chunk.bytes);
  const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const events: WebBlackboxEvent[] = [];

  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as WebBlackboxEvent);
    } catch (error) {
      throw new Error(
        `Failed to parse chunk '${chunk.chunkId}' from '${chunk.path}': ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  return events;
}

function chunkSourceIntersectsRange(
  chunk: Pick<EventChunkSource, "monoStart" | "monoEnd">,
  range: PlayerRange
): boolean {
  if (
    Number.isFinite(chunk.monoEnd) &&
    range.monoStart !== undefined &&
    chunk.monoEnd < range.monoStart
  ) {
    return false;
  }

  if (
    Number.isFinite(chunk.monoStart) &&
    range.monoEnd !== undefined &&
    chunk.monoStart > range.monoEnd
  ) {
    return false;
  }

  return true;
}

async function decryptArchiveBytes(
  path: string,
  bytes: Uint8Array,
  archiveKey: CryptoKey | null,
  encryptedFiles: Record<string, ArchiveEncryptedFileMeta>
): Promise<Uint8Array> {
  const encryptedFile = encryptedFiles[path];

  if (!encryptedFile) {
    return bytes;
  }

  if (!archiveKey) {
    throw new Error("Archive is encrypted. Missing decryption key.");
  }

  return decryptBytes(bytes, archiveKey, fromBase64(encryptedFile.ivBase64));
}

/** Decodes one chunk's codec layer, stopping once it outgrows `maxOutputBytes`. */
async function decodeChunkBytes(
  bytes: Uint8Array,
  codec: ChunkCodec,
  maxOutputBytes: number
): Promise<Uint8Array> {
  const decoded =
    codec === "none"
      ? bytes
      : ((await tryDecodeChunkWithStreams(bytes, codec, maxOutputBytes)) ??
        (await tryDecodeChunkWithNodeZlib(bytes, codec, maxOutputBytes)));

  if (!decoded) {
    throw new Error(`Archive chunk codec '${codec}' is not supported in this runtime.`);
  }

  if (decoded.byteLength > maxOutputBytes) {
    throw chunkDecodeLimitError(maxOutputBytes);
  }

  return decoded;
}

function chunkDecodeLimitError(maxOutputBytes: number): ArchiveDecompressionLimitError {
  return new ArchiveDecompressionLimitError(
    `Archive event chunk decodes to more than the ${maxOutputBytes} byte limit.`
  );
}

async function tryDecodeChunkWithStreams(
  bytes: Uint8Array,
  codec: ChunkCodec,
  maxOutputBytes: number
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined" || typeof Blob === "undefined") {
    return null;
  }

  for (const format of codecFormats(codec)) {
    try {
      const stream = new Blob([toArrayBuffer(bytes)])
        .stream()
        .pipeThrough(new DecompressionStream(format as CompressionFormat));
      return await readReadableStreamWithTimeout(stream, codec, format, maxOutputBytes);
    } catch (error) {
      if (error instanceof ArchiveDecompressionLimitError) {
        throw error;
      }

      continue;
    }
  }

  return null;
}

async function readReadableStream(
  stream: ReadableStream<Uint8Array>,
  maxOutputBytes: number
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    if (!value) {
      continue;
    }

    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
    totalLength += chunk.byteLength;

    if (totalLength > maxOutputBytes) {
      void reader.cancel().catch(() => undefined);
      throw chunkDecodeLimitError(maxOutputBytes);
    }

    chunks.push(chunk);
  }

  const output = new Uint8Array(totalLength);
  let cursor = 0;

  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return output;
}

async function readReadableStreamWithTimeout(
  stream: ReadableStream<Uint8Array>,
  codec: ChunkCodec,
  format: string,
  maxOutputBytes: number
): Promise<Uint8Array> {
  return withTimeout(
    readReadableStream(stream, maxOutputBytes),
    STREAM_CODEC_TIMEOUT_MS,
    `Chunk codec '${codec}' decode timed out for format '${format}'.`
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function tryDecodeChunkWithNodeZlib(
  bytes: Uint8Array,
  codec: ChunkCodec,
  maxOutputBytes: number
): Promise<Uint8Array | null> {
  const zlib = await loadNodeZlib();

  if (!zlib) {
    return null;
  }

  const options: NodeZlibOptions | undefined = Number.isFinite(maxOutputBytes)
    ? { maxOutputLength: Math.max(1, Math.floor(maxOutputBytes)) }
    : undefined;

  try {
    if (codec === "gzip" && typeof zlib.gunzipSync === "function") {
      return cloneBytes(zlib.gunzipSync(bytes, options));
    }

    if (codec === "br" && typeof zlib.brotliDecompressSync === "function") {
      return cloneBytes(zlib.brotliDecompressSync(bytes, options));
    }

    if (codec === "zst" && typeof zlib.zstdDecompressSync === "function") {
      return cloneBytes(zlib.zstdDecompressSync(bytes, options));
    }
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") {
      throw chunkDecodeLimitError(maxOutputBytes);
    }

    return null;
  }

  return null;
}

async function loadNodeZlib(): Promise<NodeZlibLike | null> {
  if (
    typeof process === "undefined" ||
    typeof process.versions !== "object" ||
    typeof process.versions?.node !== "string"
  ) {
    return null;
  }

  try {
    const module = await import("node:zlib");
    return module as unknown as NodeZlibLike;
  } catch {
    return null;
  }
}

function codecFormats(codec: ChunkCodec): string[] {
  if (codec === "gzip") {
    return ["gzip"];
  }

  if (codec === "br") {
    return ["brotli", "br"];
  }

  if (codec === "zst") {
    return ["zstd", "zst"];
  }

  return [];
}

function parseChunkIdFromPath(path: string): string | null {
  const match = /^events\/(.+)\.ndjson$/.exec(path);
  return match?.[1] ?? null;
}

function withinRange(event: WebBlackboxEvent, range?: PlayerRange): boolean {
  if (!range) {
    return true;
  }

  if (range.monoStart !== undefined && event.mono < range.monoStart) {
    return false;
  }

  if (range.monoEnd !== undefined && event.mono > range.monoEnd) {
    return false;
  }

  return true;
}

function isRangeUnbounded(range?: PlayerRange): boolean {
  return !range || (range.monoStart === undefined && range.monoEnd === undefined);
}

function matchesText(event: WebBlackboxEvent, term: string): boolean {
  if (event.type.toLowerCase().includes(term)) {
    return true;
  }

  if (event.id.toLowerCase().includes(term)) {
    return true;
  }

  return JSON.stringify(event.data).toLowerCase().includes(term);
}

function collectInvertedCandidateIds(
  inverted: Map<string, string[]>,
  query: string
): Set<string> | null {
  const normalized = query.trim().toLowerCase();

  if (!normalized) {
    return null;
  }

  const tokens = normalized
    .split(/[^a-zA-Z0-9_:.\-/]+/g)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  const keys = new Set<string>([normalized, ...tokens]);
  const output = new Set<string>();

  for (const key of keys) {
    const eventIds = inverted.get(key);

    if (!eventIds) {
      continue;
    }

    for (const eventId of eventIds) {
      output.add(eventId);
    }
  }

  return output.size > 0 ? output : null;
}

function intersectCandidateIds(
  left: Set<string> | null,
  right: Set<string> | null
): Set<string> | null {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  const intersection = new Set<string>();

  for (const value of smaller) {
    if (larger.has(value)) {
      intersection.add(value);
    }
  }

  return intersection;
}

function computeTextScore(event: WebBlackboxEvent, term: string): number {
  let score = 0;

  if (event.type.toLowerCase().includes(term)) {
    score += 6;
  }

  if (event.id.toLowerCase().includes(term)) {
    score += 4;
  }

  const payload = JSON.stringify(event.data).toLowerCase();

  if (payload.includes(term)) {
    score += 2;
  }

  return score;
}

function createActionSpan(actId: string, triggerEventId: string, mono: number): ActionSpan {
  return {
    actId,
    startMono: mono,
    endMono: mono,
    eventIds: [],
    triggerEventId,
    requestCount: 0,
    errorCount: 0
  };
}

function updateActionStats(span: ActionSpan, event: WebBlackboxEvent): void {
  if (event.type === "network.request") {
    span.requestCount += 1;
  }

  if (isErrorEvent(event)) {
    span.errorCount += 1;
  }
}

async function readJson<TValue>(zip: JSZip, path: string): Promise<TValue> {
  const content = await readZipFileText(zip, path);
  return JSON.parse(content) as TValue;
}

async function readIntegrityManifest(
  zip: JSZip,
  archiveKey: CryptoKey | null,
  encryptedFiles: Record<string, ArchiveEncryptedFileMeta>
): Promise<HashesManifest> {
  const rawBytes = await readZipFileBytes(zip, ARCHIVE_INTEGRITY_PATH);
  const bytes = await decryptArchiveBytes(
    ARCHIVE_INTEGRITY_PATH,
    rawBytes,
    archiveKey,
    encryptedFiles
  );
  return JSON.parse(new TextDecoder().decode(bytes)) as HashesManifest;
}

async function readIntegrityArchiveJson<TValue>(
  zip: JSZip,
  integrity: HashesManifest,
  path: string,
  archiveKey: CryptoKey | null,
  encryptedFiles: Record<string, ArchiveEncryptedFileMeta>
): Promise<TValue> {
  const rawBytes = await readZipFileBytes(zip, path);
  await assertArchiveFileIntegrity(zip, integrity, path, rawBytes);
  const bytes = await decryptArchiveBytes(path, rawBytes, archiveKey, encryptedFiles);
  return JSON.parse(new TextDecoder().decode(bytes)) as TValue;
}

async function readOptionalIntegrityArchiveJson<TValue>(
  zip: JSZip,
  integrity: HashesManifest,
  path: string,
  archiveKey: CryptoKey | null,
  encryptedFiles: Record<string, ArchiveEncryptedFileMeta>
): Promise<TValue | null> {
  if (!zip.file(path)) {
    return null;
  }

  return readIntegrityArchiveJson<TValue>(zip, integrity, path, archiveKey, encryptedFiles);
}

async function readZipFileBytes(zip: JSZip, path: string): Promise<Uint8Array> {
  const file = zip.file(path);

  if (!file) {
    throw new Error(`Archive is missing required file: ${path}`);
  }

  return readArchiveEntryBytes(path, file);
}

async function readZipFileText(zip: JSZip, path: string): Promise<string> {
  const file = zip.file(path);

  if (!file) {
    throw new Error(`Archive is missing required file: ${path}`);
  }

  return new TextDecoder().decode(await readArchiveEntryBytes(path, file));
}

async function assertManifestIntegrity(zip: JSZip, integrity: HashesManifest): Promise<void> {
  const actual = await sha256Hex(await readZipFileBytes(zip, "manifest.json"));

  if (actual !== integrity.manifestSha256) {
    throw new Error("Archive integrity mismatch for manifest.json");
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

async function assertArchiveFileIntegrity(
  zip: JSZip,
  integrity: HashesManifest,
  path: string,
  bytes?: Uint8Array
): Promise<void> {
  const expected = integrity.files[path];

  if (!expected) {
    throw new Error(`Archive integrity manifest is missing hash for ${path}`);
  }

  const actual = await sha256Hex(bytes ?? (await readZipFileBytes(zip, path)));

  if (actual !== expected) {
    throw new Error(`Archive integrity mismatch for ${path}`);
  }
}

function parseBlobPath(path: string): { hash: string; extension: string } | null {
  const prefixed = /^blobs\/sha256-([^.]+)\.(.+)$/.exec(path);

  if (!prefixed) {
    return null;
  }

  const hash = prefixed[1];
  const extension = prefixed[2];

  if (!hash || !extension) {
    return null;
  }

  return { hash, extension };
}

function setBlobAliasIfAbsent(
  blobsByHash: Map<string, BlobRef>,
  alias: string,
  blob: BlobRef
): void {
  if (!blobsByHash.has(alias)) {
    blobsByHash.set(alias, blob);
  }
}

function resolveBlobByKey(blobsByHash: Map<string, BlobRef>, input: string): BlobRef | null {
  const candidate = normalizeBlobHashCandidate(input);

  if (!candidate) {
    return null;
  }

  return blobsByHash.get(candidate) ?? null;
}

function normalizeBlobHashCandidate(value: string): string | null {
  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("blobs/")) {
    return trimmed;
  }

  return trimmed.startsWith("sha256-") ? trimmed.slice("sha256-".length) : trimmed;
}

async function deriveArchiveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number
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
    ["decrypt"]
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;

  if (subtle) {
    const digest = await subtle.digest("SHA-256", toArrayBuffer(bytes));
    const output = new Uint8Array(digest);
    let hex = "";

    for (const value of output) {
      hex += value.toString(16).padStart(2, "0");
    }

    return hex;
  }

  const fromNode = await sha256HexWithNodeCrypto(bytes);

  if (fromNode) {
    return fromNode;
  }

  throw new Error("Web Crypto API or Node crypto is required for SHA-256 hashing.");
}

async function decryptBytes(
  bytes: Uint8Array,
  key: CryptoKey,
  iv: Uint8Array
): Promise<Uint8Array> {
  const cryptoApi = requireCryptoApi();
  const decrypted = await cryptoApi.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv)
    },
    key,
    toArrayBuffer(bytes)
  );

  return new Uint8Array(decrypted);
}

function requireCryptoApi(): Crypto {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.subtle !== "undefined") {
    return globalThis.crypto;
  }

  throw new Error("Web Crypto API is required to open encrypted archives.");
}

let nodeCryptoPromise: Promise<typeof import("node:crypto") | null> | null = null;

async function sha256HexWithNodeCrypto(bytes: Uint8Array): Promise<string | null> {
  const runtime = globalThis as typeof globalThis & {
    process?: {
      versions?: {
        node?: string;
      };
    };
  };

  if (!runtime.process?.versions?.node) {
    return null;
  }

  nodeCryptoPromise ??= import("node:crypto").catch(() => null);
  const nodeCrypto = await nodeCryptoPromise;

  if (!nodeCrypto) {
    return null;
  }

  return nodeCrypto.createHash("sha256").update(bytes).digest("hex");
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

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function normalizeOpenInput(input: PlayerOpenInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {
    return input;
  }

  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }

  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return new Uint8Array(await input.arrayBuffer());
  }

  throw new Error("Unsupported archive input type.");
}
