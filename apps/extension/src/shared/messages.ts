import type {
  CaptureMode,
  CapturePolicy,
  ExportPolicy,
  FreezeReason,
  PrivacyScannerFindingKind,
  SamplingProfile
} from "@webblackbox/protocol";

import type { ExportResult } from "@webblackbox/pipeline";
import type { RawRecorderEvent } from "@webblackbox/recorder";

export const OFFSCREEN_RECONNECT = "sw.offscreen-reconnect";

export const PORT_NAMES = {
  content: "webblackbox:content",
  popup: "webblackbox:popup",
  options: "webblackbox:options",
  sessions: "webblackbox:sessions",
  offscreen: "webblackbox:offscreen"
} as const;

export type FullModeVisualCapture = "screenshots" | "recording" | "both" | "none";
export type ExportVisuals = Pick<ExportPolicy, "includeScreenshots" | "includeScreenRecordings">;

export type UiStartSessionMessage = {
  kind: "ui.start";
  tabId?: number;
  mode: CaptureMode;
  reloadPage?: boolean;
  visualCapture?: FullModeVisualCapture;
  /**
   * Backward-compatible alias for older popup/runtime callers. New callers
   * should send `visualCapture` so screenshots can be disabled for
   * recording-only full sessions.
   */
  recordScreen?: boolean;
};

export type UiStopSessionMessage = {
  kind: "ui.stop";
  tabId?: number;
};

export type UiExportSessionMessage = {
  kind: "ui.export";
  sid: string;
  passphrase?: string;
  saveAs?: boolean;
  policy?: Partial<ExportPolicy>;
};

export type UiDeleteSessionMessage = {
  kind: "ui.delete";
  sid: string;
};

export type UiAnnotateSessionMessage = {
  kind: "ui.annotate";
  sid: string;
  tags?: string[];
  note?: string;
};

export type UiRequestSessionListMessage = {
  kind: "ui.request-session-list";
};

export type ContentEventBatchMessage = {
  kind: "content.events";
  events: RawRecorderEvent[];
};

export type ContentMarkerMessage = {
  kind: "content.marker";
  message: string;
};

export type ContentReadyMessage = {
  kind: "content.ready";
};

export type ContentStopDrainedMessage = {
  kind: "content.stop-drained";
  sid: string;
};

export type ExtensionInboundMessage =
  | UiStartSessionMessage
  | UiStopSessionMessage
  | UiExportSessionMessage
  | UiDeleteSessionMessage
  | UiAnnotateSessionMessage
  | UiRequestSessionListMessage
  | ContentEventBatchMessage
  | ContentMarkerMessage
  | ContentReadyMessage
  | ContentStopDrainedMessage;

export type RecordingStatusMessage = {
  kind: "sw.recording-status";
  active: boolean;
  sid?: string;
  mode?: CaptureMode;
  sampling?: Pick<
    SamplingProfile,
    | "mousemoveHz"
    | "scrollHz"
    | "domFlushMs"
    | "snapshotIntervalMs"
    | "screenshotIdleMs"
    | "bodyCaptureMaxBytes"
  >;
  capturePolicy?: CapturePolicy;
};

export type FreezeNoticeMessage = {
  kind: "sw.freeze";
  sid: string;
  reason: FreezeReason;
};

export type SessionListItem = {
  sid: string;
  tabId: number;
  mode: CaptureMode;
  startedAt: number;
  active: boolean;
  visuals?: ExportVisuals;
  stoppedAt?: number;
  url?: string;
  title?: string;
  ringBufferMinutes?: number;
  eventCount?: number;
  errorCount?: number;
  budgetAlertCount?: number;
  sizeBytes?: number;
  tags?: string[];
  note?: string;
};

export type SessionListMessage = {
  kind: "sw.session-list";
  sessions: SessionListItem[];
};

export type ExportStatusMessage = {
  kind: "sw.export-status";
  sid: string;
  ok: boolean;
  fileName?: string;
  error?: string;
  privacyWarning?: ExportPrivacyWarning;
  sizeTrimmed?: ExportResult["sizeTrimmed"];
};

export type ExportPrivacyWarning = {
  findingCount: number;
  summary: string;
  findings: Array<{
    kind: PrivacyScannerFindingKind;
    path: string;
    matchCount: number;
  }>;
};

export type PipelineStatusMessage = {
  kind: "sw.pipeline-status";
  activeSessions: number;
  sessions: SessionListItem[];
  updatedAt: number;
};

export type ExtensionOutboundMessage =
  | RecordingStatusMessage
  | FreezeNoticeMessage
  | SessionListMessage
  | ExportStatusMessage
  | PipelineStatusMessage;
