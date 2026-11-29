/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import {
  DEFAULT_CAPTURE_POLICY,
  type PrivacyManifest,
  type WebBlackboxEvent
} from "@webblackbox/protocol";
import { describeAbsentMedia, EvidenceStage } from "./evidence-stage.js";
import { createPlayerI18n } from "./lib/i18n.js";
import { buildSessionTriage } from "./lib/triage.js";

afterEach(cleanup);
const m = createPlayerI18n("zh-CN").messages;

describe("evidence stage", () => {
  it("distinguishes capture policy, export exclusions and unknown media coverage", () => {
    const manifest: PrivacyManifest = {
      schemaVersion: 1,
      generatedAt: "",
      categories: [],
      scanner: {
        scannedAt: "2026-01-01T00:00:00Z",
        preEncryption: true,
        status: "passed",
        findings: []
      },
      encryption: { archive: "plaintext" },
      totals: { events: 0, blobs: 0, privacyViolations: 0 }
    };
    expect(describeAbsentMedia(undefined, m)).toBe(m.evidenceNoMedia);
    manifest.effectivePolicy = DEFAULT_CAPTURE_POLICY;
    expect(describeAbsentMedia(manifest, m)).toBe(m.evidenceMediaOff);
    manifest.transfer = {
      destination: "local-download",
      archiveKeyEnvelope: "none",
      encrypted: false,
      includeScreenshots: false,
      includeScreenRecordings: false,
      maxArchiveBytes: null,
      recentWindowMs: null,
      shareEligible: false,
      computedAt: ""
    };
    manifest.effectivePolicy = {
      ...DEFAULT_CAPTURE_POLICY,
      categories: { ...DEFAULT_CAPTURE_POLICY.categories, screenshots: "masked" }
    };
    expect(describeAbsentMedia(manifest, m)).toContain(m.evidenceShotsExcluded);
    expect(describeAbsentMedia(manifest, m)).toContain(m.evidenceVideoOff);
    delete manifest.effectivePolicy;
    expect(describeAbsentMedia(manifest, m)).toBe(m.evidenceMediaExcluded);
  });
  it("lets users inspect each captured event using localized, privacy-safe labels", async () => {
    const base = { v: 1, sid: "S", tab: 1, t: 1, mono: 0 } as const;
    const events: WebBlackboxEvent[] = [
      {
        ...base,
        id: "click",
        type: "user.click",
        ref: { act: "A" },
        data: { target: { tag: "BUTTON", text: "private text" } }
      },
      {
        ...base,
        id: "request",
        mono: 2,
        type: "network.request",
        ref: { req: "R", act: "A" },
        data: { method: "POST", url: "/api/save?token=private" }
      },
      {
        ...base,
        id: "response",
        mono: 5,
        type: "network.response",
        ref: { req: "R" },
        data: { status: 503 }
      }
    ];
    const result = buildSessionTriage(events, [], 1000);
    const focus = vi.fn();
    render(
      <EvidenceStage
        messages={m}
        triage={result}
        item={result.primary}
        eventById={new Map(events.map((e) => [e.id, e]))}
        minMono={0}
        hasPlayback={true}
        selectedId="response"
        mediaMessage={m.evidenceMediaOff}
        firstMedia={null}
        onFocus={focus}
        onSelect={vi.fn()}
        onReveal={vi.fn()}
        onCopy={vi.fn()}
        onSlowest={vi.fn()}
      />
    );
    expect(screen.getByRole("heading").textContent).toContain("POST /api/save · HTTP 503");
    expect(document.body.textContent).not.toContain("private");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /点击按钮/ }));
    await user.click(screen.getByRole("button", { name: /POST/ }));
    await user.click(screen.getByRole("button", { name: /HTTP 503/ }));
    expect(focus.mock.calls).toEqual([["click"], ["request"], ["response"]]);
  });
});
