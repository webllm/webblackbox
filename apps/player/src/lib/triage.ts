import { classifyNetworkOutcome, type NetworkWaterfallEntry } from "@webblackbox/player-sdk";
import {
  extractNetworkResponseSummary,
  extractRequestId,
  sanitizeUrlForPrivacy,
  type WebBlackboxEvent
} from "@webblackbox/protocol";
import { asRecord, asString } from "./parsing.js";

type EvidenceKind = "http" | "transport" | "js" | "activity";

export type EvidenceItem = {
  kind: EvidenceKind;
  eventId: string;
  triggerId: string | null;
  requestEventId: string | null;
  redirectRequestIds?: string[];
  responseId: string | null;
  reqId: string | null;
  actId: string | null;
  priority: number;
  mono: number;
};

type Origin = Pick<WebBlackboxEvent, "sid" | "tab" | "cdp" | "frame" | "tgt">;
type RequestEvidence = {
  origin: Origin;
  ambiguous: boolean;
  request?: WebBlackboxEvent;
  response?: WebBlackboxEvent;
  failure?: WebBlackboxEvent;
};

function compatible(a: Origin, b: Origin): boolean {
  return (
    a.sid === b.sid &&
    a.tab === b.tab &&
    (!a.cdp || !b.cdp || a.cdp === b.cdp) &&
    (!a.frame || !b.frame || a.frame === b.frame) &&
    (!a.tgt || !b.tgt || a.tgt === b.tgt)
  );
}

function isRecordedTrigger(event: WebBlackboxEvent): boolean {
  switch (event.type) {
    case "user.click":
    case "user.dblclick":
    case "user.submit":
    case "user.marker":
    case "nav.commit":
      return true;
    case "user.keydown":
      return ["Enter", "NumpadEnter", "Space", " "].includes(
        asString(asRecord(event.data)?.key) ?? ""
      );
    default:
      return false;
  }
}

/** Read only recorded method and privacy-safe route. Waterfall display defaults are synthetic. */
export function evidenceRequestFields(event: WebBlackboxEvent) {
  const payload = asRecord(event.data);
  const nested = asRecord(payload?.request) ?? asRecord(payload?.response);
  const url = asString(nested?.url) ?? asString(payload?.url);
  return {
    method: asString(nested?.method) ?? asString(payload?.method),
    url: url ? sanitizeUrlForPrivacy(url) : null
  };
}

export function findFirstErrorEvent(events: WebBlackboxEvent[]): WebBlackboxEvent | null {
  return events.find((event) => event.lvl === "error" || event.type.startsWith("error.")) ?? null;
}

export function findSlowestRequest(entries: NetworkWaterfallEntry[]): NetworkWaterfallEntry | null {
  return entries.reduce<NetworkWaterfallEntry | null>(
    (slowest, entry) => (!slowest || entry.durationMs > slowest.durationMs ? entry : slowest),
    null
  );
}

/** Build once per archive. Events are in normalized playback order, including clipped archives. */
export function buildSessionTriage(
  events: WebBlackboxEvent[],
  entries: NetworkWaterfallEntry[],
  slowRequestMs: number
) {
  let failedRequests = 0,
    httpErrors = 0,
    transportFailures = 0,
    slowRequests = 0,
    jsExceptions = 0;
  for (const entry of entries) {
    const outcome = classifyNetworkOutcome(entry);
    if (outcome.isFailure) failedRequests++;
    if (outcome.httpError) httpErrors++;
    if (outcome.transportFailed) transportFailures++;
    if (entry.durationMs >= slowRequestMs) slowRequests++;
  }

  const scopedRequestIds = new Map<string, string>();
  const redirectParents = new Map<string, string>();
  for (const entry of entries) {
    if (entry.recordedRequestId) {
      for (const eventId of entry.eventIds) scopedRequestIds.set(eventId, entry.reqId);
    }
    for (const redirect of entry.redirects ?? []) {
      redirectParents.set(redirect.nextRequestEventId, redirect.requestEventId);
    }
  }
  const requestIdOf = (event: WebBlackboxEvent) =>
    scopedRequestIds.get(event.id) ?? extractRequestId(event);
  const requestAtEvent = new Map<string, WebBlackboxEvent>();
  const triggers = new Map<string, WebBlackboxEvent | null>();
  const requests = new Map<string, RequestEvidence>();
  const latestRequestForAction = new Map<string, WebBlackboxEvent>();
  let latestAction: WebBlackboxEvent | undefined;
  let latestNetwork: WebBlackboxEvent | undefined;

  for (const event of events) {
    if (isRecordedTrigger(event)) {
      latestAction = event;
      if (event.ref?.act) {
        triggers.set(event.ref.act, triggers.has(event.ref.act) ? null : event);
      }
    } else if (event.type === "user.input" || event.type === "user.keydown") {
      latestAction = event;
    }

    if (!["network.request", "network.response", "network.failed"].includes(event.type)) continue;
    latestNetwork = event;
    const reqId = requestIdOf(event);
    if (!reqId) continue;
    let bucket = requests.get(reqId);
    if (!bucket) {
      const { sid, tab, cdp, frame, tgt } = event;
      bucket = { origin: { sid, tab, cdp, frame, tgt }, ambiguous: false };
      requests.set(reqId, bucket);
    }
    if (!compatible(bucket.origin, event)) bucket.ambiguous = true;
    bucket.origin.cdp ??= event.cdp;
    bucket.origin.frame ??= event.frame;
    bucket.origin.tgt ??= event.tgt;

    if (event.type === "network.request") {
      if (bucket.request && redirectParents.get(event.id) !== bucket.request.id)
        bucket.ambiguous = true;
      bucket.request = event;
      bucket.response = bucket.failure = undefined;
      if (event.ref?.act) latestRequestForAction.set(event.ref.act, event);
    } else if (event.type === "network.response") {
      bucket.response = event;
    } else {
      bucket.failure = event;
    }
    if (bucket.request) requestAtEvent.set(event.id, bucket.request);
  }

  function item(event: WebBlackboxEvent, kind: EvidenceKind): EvidenceItem {
    const isNetwork = event.type.startsWith("network.");
    const reqId = isNetwork ? requestIdOf(event) : null;
    const bucket = reqId ? requests.get(reqId) : undefined;
    const request = bucket && !bucket.ambiguous ? requestAtEvent.get(event.id) : undefined;
    const redirectRequestIds: string[] = [];
    const visited = new Set<string>();
    let first = request;
    while (first && !visited.has(first.id)) {
      visited.add(first.id);
      const parentId = redirectParents.get(first.id);
      const parent = parentId ? requestAtEvent.get(parentId) : undefined;
      if (!parent || parent === first || parent.mono > first.mono || visited.has(parent.id)) break;
      redirectRequestIds.push(parent.id);
      first = parent;
    }
    const act = (isNetwork ? first : event)?.ref?.act;
    const candidate = act ? triggers.get(act) : null;
    const trigger =
      candidate &&
      candidate.mono <= (first ?? event).mono &&
      compatible(candidate, bucket?.origin ?? event)
        ? candidate
        : null;
    const status = kind === "http" ? extractNetworkResponseSummary(event.data).status : null;
    const canceled = kind === "transport" && asRecord(event.data)?.canceled === true;
    const priority = canceled
      ? 4
      : (trigger ? 0 : 2) + (status !== null && (status < 500 || status >= 600) ? 1 : 0);
    const response = bucket?.response;
    return {
      kind,
      eventId: event.id,
      reqId: bucket?.ambiguous ? null : reqId,
      actId: trigger?.ref?.act ?? null,
      triggerId: trigger?.id ?? null,
      requestEventId: request?.id ?? null,
      ...(redirectRequestIds.length && { redirectRequestIds: redirectRequestIds.reverse() }),
      responseId:
        !bucket?.ambiguous &&
        response &&
        response.mono <= event.mono &&
        (kind === "transport" || kind === "activity")
          ? response.id
          : null,
      priority,
      mono: event.mono
    };
  }

  const findings: EvidenceItem[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    let kind: EvidenceKind;
    if (event.type === "error.exception" || event.type === "error.unhandledrejection") kind = "js";
    else if (event.type === "network.failed") kind = "transport";
    else if (
      event.type === "network.response" &&
      classifyNetworkOutcome({
        status: extractNetworkResponseSummary(event.data).status,
        failed: false
      }).httpError
    )
      kind = "http";
    else continue;
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    if (kind === "js") jsExceptions++;
    findings.push(item(event, kind));
  }
  // The input is already chronological. Use event IDs for deterministic equal-time ties.
  findings.sort(
    (a, b) => a.priority - b.priority || a.mono - b.mono || a.eventId.localeCompare(b.eventId)
  );

  let recent = latestAction ?? latestNetwork;
  const recentRequest = latestAction?.ref?.act
    ? latestRequestForAction.get(latestAction.ref.act)
    : undefined;
  if (latestAction && recentRequest) {
    const bucket = requests.get(requestIdOf(recentRequest) ?? "");
    if (
      bucket &&
      !bucket.ambiguous &&
      item(recentRequest, "activity").triggerId === latestAction.id
    ) {
      recent = bucket.failure ?? bucket.response ?? recentRequest;
    }
  }
  const primary = findings.find((finding) => finding.priority < 4) ?? null;
  return {
    findings,
    primary,
    recent: recent ? item(recent, "activity") : null,
    httpErrors,
    transportFailures,
    failedRequests,
    jsExceptions,
    slowRequests,
    firstError: findFirstErrorEvent(events),
    slowestRequest: findSlowestRequest(entries)
  };
}

export type SessionTriage = ReturnType<typeof buildSessionTriage>;
