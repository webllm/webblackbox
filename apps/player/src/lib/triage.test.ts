import { describe, expect, it } from "vitest";
import type { WebBlackboxEvent as Event } from "@webblackbox/protocol";
import type { NetworkWaterfallEntry } from "@webblackbox/player-sdk";
import { buildSessionTriage, evidenceRequestFields } from "./triage.js";
import { normalizePlaybackEvents } from "./playback-time.js";

function event(
  id: string,
  type: Event["type"],
  mono: number,
  ref?: Event["ref"],
  data: unknown = {},
  scope: Partial<Event> = {}
): Event {
  return { v: 1, sid: "S", tab: 1, id, type, mono, t: 90_000 + mono, ref, data, ...scope };
}
function entry(reqId: string, status?: number, failed = false): NetworkWaterfallEntry {
  return {
    reqId,
    status,
    failed,
    url: "/save",
    method: "POST",
    startMono: 0,
    endMono: 10,
    durationMs: 10,
    startWallTime: 0,
    endWallTime: 10,
    requestHeaders: {},
    responseHeaders: {},
    eventIds: []
  };
}

describe("archive evidence", () => {
  it("follows the sixth request back to its initiating action across a later click and mixed clocks", () => {
    const events = [
      event("background", "network.response", 0, { req: "bg" }, { status: 404 }),
      event("click", "user.click", 1, { act: "A" }),
      ...Array.from({ length: 6 }, (_, i) =>
        event("req" + i, "network.request", i + 2, { act: "A", req: "R" + i })
      ),
      event("other", "user.click", 10, { act: "B" }),
      event(
        "response",
        "network.response",
        1_000_000,
        { act: "B", req: "R5" },
        { response: { status: 503 } },
        { t: 90_011 }
      ),
      event("finished", "network.finished", 15, { req: "R5" })
    ];
    const { events: normalized, rawMonoByEventId } = normalizePlaybackEvents(events);
    const triage = buildSessionTriage(normalized, [entry("bg", 404), entry("R5", 503)], 1000);
    expect(triage.primary).toMatchObject({
      kind: "http",
      triggerId: "click",
      requestEventId: "req5",
      eventId: "response",
      actId: "A",
      mono: 90_011
    });
    expect(rawMonoByEventId.get("response")).toBe(1_000_000);
    expect(triage.findings.map((f) => f.eventId)).toEqual(["response", "background"]);
  });

  it("retains the initiating click and each recorded redirect as the response crosses a later action", () => {
    const events = [
      event("click", "user.click", 0, { act: "A" }),
      event("one", "network.request", 1, { act: "A", req: "R" }),
      event("later", "user.click", 2, { act: "B" }),
      event(
        "two",
        "network.request",
        3,
        { act: "B", req: "R" },
        { request: { url: "/save" }, redirectResponse: { status: 302 } }
      ),
      event("503", "network.response", 4, { act: "B", req: "R" }, { status: 503 })
    ];
    const row = {
      ...entry("R", 503),
      redirects: [{ requestEventId: "one", nextRequestEventId: "two", status: 302 }]
    };
    expect(buildSessionTriage(events, [row], 1000).primary).toMatchObject({
      triggerId: "click",
      actId: "A",
      redirectRequestIds: ["one"],
      requestEventId: "two",
      eventId: "503",
      reqId: "R"
    });
    expect(buildSessionTriage(events, [entry("R", 503)], 1000).primary?.requestEventId).toBeNull();
  });

  it("counts distinct requests and JS exceptions and preserves both raw failure anchors", () => {
    const js = event("js", "error.unhandledrejection", 5, { act: "A" });
    const events = [
      event("click", "user.click", 1, { act: "A" }),
      event("req", "network.request", 2, { act: "A", req: "R" }),
      event("503", "network.response", 3, { req: "R" }, { status: 503 }),
      event("fail", "network.failed", 4, { req: "R" }),
      js,
      js,
      event("resource", "error.resource", 6),
      event("assert", "error.assert", 7),
      event("console", "console.entry", 8, {}, { level: "error" }),
      event("opaque", "network.response", 9, { req: "opaque" }, { status: 0, ok: false })
    ];
    const result = buildSessionTriage(events, [entry("R", 503, true), entry("opaque", 0)], 1000);
    expect(result).toMatchObject({
      failedRequests: 1,
      httpErrors: 1,
      transportFailures: 1,
      jsExceptions: 1
    });
    expect(result.findings.map((f) => f.eventId)).toEqual(["503", "fail", "js"]);
    expect(result.findings[1]).toMatchObject({
      triggerId: "click",
      requestEventId: "req",
      responseId: "503"
    });
  });

  it("leaves clipped, unidentifiable and conflicting events individually inspectable", () => {
    const events = [
      event("near", "user.click", 0),
      event("orphan", "network.response", 1, undefined, { status: 503 }),
      event("responseOnly", "network.response", 2, { act: "A", req: "missing" }, { status: 500 }),
      event("click", "user.click", 3, { act: "A" }, {}, { frame: "one" }),
      event("req", "network.request", 4, { act: "A", req: "reused" }, {}, { frame: "one" }),
      event("collision", "network.failed", 5, { act: "A", req: "reused" }, {}, { frame: "two" })
    ];
    const result = buildSessionTriage(
      events,
      [entry("missing", 500), entry("reused", undefined, true)],
      1000
    );
    expect(result.findings.map((f) => [f.eventId, f.triggerId, f.requestEventId, f.reqId])).toEqual(
      [
        ["orphan", null, null, null],
        ["responseOnly", null, null, "missing"],
        ["collision", null, null, null]
      ]
    );
  });

  it("keeps cancellation and incomplete attempts visible without auto-seeking", () => {
    const events = [
      event("click", "user.click", 1, { act: "A" }),
      event("r", "network.request", 2, { act: "A", req: "R" }),
      event("cancel", "network.failed", 3, { req: "R" }, { canceled: true })
    ];
    expect(buildSessionTriage(events, [entry("R", undefined, true)], 1000)).toMatchObject({
      primary: null,
      transportFailures: 1,
      recent: { eventId: "cancel" }
    });
    expect(buildSessionTriage(events.slice(0, 2), [entry("R")], 1000)).toMatchObject({
      primary: null,
      recent: { eventId: "r", triggerId: "click", responseId: null }
    });
    expect(buildSessionTriage([event("cfg", "meta.config", 0)], [], 1000).recent).toBeNull();
  });

  it("shows only recorded, sanitized request fields", () => {
    expect(
      evidenceRequestFields(
        event(
          "r",
          "network.request",
          0,
          {},
          { request: { url: "/api/save?secret=value#x", method: "POST" } }
        )
      )
    ).toEqual({ url: "/api/save", method: "POST" });
    expect(evidenceRequestFields(event("r", "network.response", 0))).toEqual({
      url: null,
      method: null
    });
  });
});
