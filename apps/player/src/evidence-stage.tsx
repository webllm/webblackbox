import { useMemo } from "react";
import {
  extractNetworkResponseSummary,
  type PrivacyManifest,
  type WebBlackboxEvent
} from "@webblackbox/protocol";
import { type createPlayerI18n } from "./lib/i18n.js";
import { evidenceRequestFields, type EvidenceItem, type SessionTriage } from "./lib/triage.js";
import { asRecord, asString } from "./lib/parsing.js";
import { formatMono } from "./lib/format.js";

type Messages = ReturnType<typeof createPlayerI18n>["messages"];

export function describeAbsentMedia(manifest: PrivacyManifest | null | undefined, m: Messages) {
  const policy = manifest?.effectivePolicy?.categories;
  const transfer = manifest?.transfer;
  const shots =
    policy?.screenshots === "off"
      ? "off"
      : transfer?.includeScreenshots === false
        ? "excluded"
        : "absent";
  const video =
    policy?.screenRecordings === "off"
      ? "off"
      : transfer?.includeScreenRecordings === false
        ? "excluded"
        : "absent";
  if (shots === video)
    return {
      off: m.evidenceMediaOff,
      excluded: m.evidenceMediaExcluded,
      absent: m.evidenceNoMedia
    }[shots];
  return [
    { off: m.evidenceShotsOff, excluded: m.evidenceShotsExcluded, absent: m.evidenceNoShots }[
      shots
    ],
    { off: m.evidenceVideoOff, excluded: m.evidenceVideoExcluded, absent: m.evidenceNoVideo }[video]
  ].join(" ");
}

function requestLabel(event: WebBlackboxEvent, m: Messages) {
  const { method, url } = evidenceRequestFields(event);
  return [method ?? m.evidenceMissingMethod, url ?? m.evidenceMissingUrl].join(" ");
}

function nodeLabel(event: WebBlackboxEvent, m: Messages): string {
  switch (event.type) {
    case "network.request": {
      const redirect = asRecord(asRecord(event.data)?.redirectResponse);
      return typeof redirect?.status === "number"
        ? "HTTP " + redirect.status + " → " + requestLabel(event, m)
        : requestLabel(event, m);
    }
    case "network.response": {
      const { status } = extractNetworkResponseSummary(event.data);
      return status === null ? m.evidenceMissingStatus : "HTTP " + status;
    }
    case "network.failed":
      return asRecord(event.data)?.canceled === true
        ? m.evidenceCanceled
        : m.evidenceTransportEvent;
    case "user.click":
      return asString(asRecord(asRecord(event.data)?.target)?.tag)?.toUpperCase() === "BUTTON"
        ? m.evidenceClickButton
        : m.evidenceClick;
    case "user.dblclick":
      return m.evidenceDblClick;
    case "user.input":
      return m.evidenceInput;
    case "user.submit":
      return m.evidenceSubmit;
    case "user.keydown":
      return m.evidenceKey;
    case "user.marker":
      return m.evidenceMarker;
    case "nav.commit":
      return m.evidenceNavigate;
    case "error.exception":
      return m.evidenceException;
    case "error.unhandledrejection":
      return m.evidenceRejection;
    default:
      return event.type;
  }
}

type Props = {
  messages: Messages;
  triage: SessionTriage;
  eventById: Map<string, WebBlackboxEvent>;
  minMono: number;
  hasPlayback: boolean;
  item: EvidenceItem | null;
  selectedId: string | null;
  mediaMessage: string;
  firstMedia: (() => void) | null;
  onSelect: (item: EvidenceItem) => void;
  onFocus: (id: string) => void;
  onReveal: () => void;
  onCopy: () => void;
  onSlowest: () => void;
};

export function EvidenceStage({
  messages: m,
  triage,
  eventById,
  minMono,
  hasPlayback,
  item,
  selectedId,
  mediaMessage,
  firstMedia,
  onSelect,
  onFocus,
  onReveal,
  onCopy,
  onSlowest
}: Props) {
  function title(entry: EvidenceItem) {
    const event = eventById.get(entry.eventId);
    if (!event) return entry.eventId;
    const req = entry.requestEventId ? eventById.get(entry.requestEventId) : undefined;
    const outcome = nodeLabel(event, m);
    if (event.type === "network.request") return outcome + " · " + m.evidencePending;
    if (req && req.id !== event.id) return requestLabel(req, m) + " · " + outcome;
    if (event.type.startsWith("network.") && !entry.reqId)
      return m.evidenceUnlinked + " · " + outcome;
    if (event.type === "network.response" && evidenceRequestFields(event).url)
      return requestLabel(event, m) + " · " + outcome;
    return outcome;
  }
  const options = useMemo(
    () =>
      triage.findings.map((finding, index) => (
        <option key={finding.eventId} value={finding.eventId}>
          {index + 1}. {formatMono(finding.mono - minMono)} · {title(finding)}
        </option>
      )),
    [triage, minMono, eventById, m]
  );
  const ids = item
    ? [
        ...new Set([
          item.triggerId,
          ...(item.redirectRequestIds ?? []),
          item.requestEventId,
          item.responseId,
          item.eventId
        ])
      ].filter((id): id is string => id !== null)
    : [];
  const caption =
    item?.kind === "activity"
      ? m.evidenceRecent
      : item === triage.primary
        ? m.evidencePriority
        : m.evidenceFinding;
  const metrics = [
    [m.evidenceFailed, triage.failedRequests, "affected"],
    [m.evidenceHttp, triage.httpErrors, "http"],
    [m.evidenceTransport, triage.transportFailures, "transport"],
    [m.evidenceJs, triage.jsExceptions, "js"]
  ] as const;
  return (
    <section className="evidence" aria-labelledby="evidence-title">
      <div className="evidence-heading">
        <h2 id="evidence-title">
          {item && <small>{caption}</small>}
          {item
            ? title(item)
            : hasPlayback
              ? m.evidenceOther
              : eventById.size
                ? m.evidenceMeta
                : m.evidenceEmpty}
        </h2>
        {(options.length > 1 || (options.length > 0 && !triage.primary)) && (
          <select
            aria-label={m.evidenceChoose}
            value={item?.kind === "activity" ? "" : (item?.eventId ?? "")}
            onChange={(e) => {
              const finding = triage.findings.find((f) => f.eventId === e.currentTarget.value);
              if (finding) onSelect(finding);
            }}
          >
            {!triage.primary && (
              <option value="" disabled>
                {m.evidenceChoose}
              </option>
            )}
            {options}
          </select>
        )}
      </div>
      <div className="evidence-metrics">
        <span>{m.evidenceCounts}</span>
        {metrics.map(([label, count, kind]) => (
          <span key={kind}>
            {label} <b data-evidence-count={kind}>{count}</b>
          </span>
        ))}
      </div>
      {ids.length > 0 && (
        <ol className="evidence-chain">
          {ids.map((id) => {
            const event = eventById.get(id);
            return (
              event && (
                <li key={id}>
                  <button
                    type="button"
                    data-evidence-event={id}
                    aria-controls="event-details"
                    aria-pressed={selectedId === id}
                    onClick={() => onFocus(id)}
                  >
                    {nodeLabel(event, m)} <small>{id}</small>
                  </button>
                </li>
              )
            );
          })}
        </ol>
      )}
      {mediaMessage && (
        <p className="evidence-media">
          {mediaMessage}{" "}
          {firstMedia && (
            <button type="button" onClick={firstMedia}>
              {m.evidenceFirstMedia}
            </button>
          )}
        </p>
      )}
      <div className="evidence-links">
        {item && (
          <button type="button" onClick={onReveal}>
            {m.evidenceReveal}
          </button>
        )}
        <button type="button" onClick={onCopy}>
          {m.preflightCopyBugReport}
        </button>
        {triage.slowestRequest && (
          <button type="button" onClick={onSlowest}>
            {m.preflightJumpSlowestRequest}
          </button>
        )}
      </div>
    </section>
  );
}
