import { writeFile } from "node:fs/promises";
import { FlightRecorderPipeline, MemoryPipelineStorage } from "@webblackbox/pipeline";
import { DEFAULT_CAPTURE_POLICY } from "@webblackbox/protocol";
import { WebBlackboxPlayer } from "@webblackbox/player-sdk";

const sid = "S-save-example";
const start = Date.UTC(2026, 0, 1, 12);
const origin = "https://example.test";
const attestation = "synthetic-fixture:player-save-503";
const pipeline = new FlightRecorderPipeline({
  session: {
    sid,
    tabId: 0,
    startedAt: start,
    endedAt: start + 1900,
    mode: "lite",
    url: origin,
    tags: []
  },
  storage: new MemoryPipelineStorage(),
  trustedPlaintextExemptionEvidenceRefs: [attestation],
  capturePolicy: {
    ...DEFAULT_CAPTURE_POLICY,
    captureContext: "synthetic",
    captureContextEvidenceRef: attestation,
    scope: { ...DEFAULT_CAPTURE_POLICY.scope, origin },
    encryption: {
      localAtRest: "required",
      archive: "synthetic-local-debug-exempt",
      archiveKeyEnvelope: "none"
    }
  }
});
function event(id, mono, type, data, ref) {
  const category = type.startsWith("network.")
    ? "network"
    : type === "user.input"
      ? "inputs"
      : type === "user.click"
        ? "actions"
        : "system";
  return {
    v: 1,
    sid,
    tab: 0,
    id,
    t: start + mono,
    mono,
    type,
    data,
    ref,
    privacy: {
      category,
      sensitivity: category === "inputs" ? "high" : category === "network" ? "medium" : "low",
      redacted: true
    }
  };
}
const act = "A-000001",
  req = "fetch-save-1";
const events = [
  event("E-00000001", 0, "meta.session.start", { mode: "lite" }),
  event("E-00000002", 380, "user.input", {
    target: { tag: "INPUT" },
    inputType: "text",
    length: 5,
    valueRedacted: true
  }),
  event("E-00000003", 950, "user.click", { target: { tag: "BUTTON" } }, { act }),
  event(
    "E-00000004",
    980,
    "network.request",
    { reqId: req, requestId: req, method: "POST", url: "/api/save", postDataSize: 5 },
    { act, req }
  ),
  event(
    "E-00000005",
    1260,
    "network.response",
    {
      reqId: req,
      requestId: req,
      method: "POST",
      status: 503,
      ok: false,
      url: "/api/save",
      duration: 280
    },
    { act, req }
  ),
  event("E-00000006", 1900, "meta.session.end", { reason: "complete" })
];
await pipeline.start();
for (const e of events) await pipeline.ingest(e);
const { bytes } = await pipeline.exportBundle({
  includeScreenshots: false,
  includeScreenRecordings: false,
  recentWindowMs: null,
  maxArchiveBytes: null
});
const player = await WebBlackboxPlayer.open(bytes);
const [request] = player.getNetworkWaterfall();
if (
  player.events.length !== events.length ||
  request?.status !== 503 ||
  request.failed ||
  request.actionId !== act ||
  !player.generateBugReport().includes("POST /api/save -> 503")
)
  throw new Error("Invalid save example");
await writeFile(new URL("../public/examples/save-503.webblackbox", import.meta.url), bytes);
