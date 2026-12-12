import { describe, expect, it } from "vitest";

import {
  shouldAllowStopDrainContentEvent,
  shouldStopForCaptureScopeOriginChange,
  shouldStopForEnterpriseOriginPolicy
} from "./capture-scope.js";

describe("capture-scope", () => {
  it("drains only the matching tab and session through the stop boundary, plus final snapshots", () => {
    const session = { sid: "current", tabId: 1, startedAt: 10, stopRequestedAt: 40 };
    const click = {
      source: "content" as const,
      rawType: "click",
      sid: "current",
      tabId: 1,
      t: 40,
      mono: 1,
      payload: {}
    };
    expect(shouldAllowStopDrainContentEvent(session, click)).toBe(true);
    expect(
      shouldAllowStopDrainContentEvent(session, { ...click, rawType: "pageError", t: 30 })
    ).toBe(true);
    expect(
      shouldAllowStopDrainContentEvent(session, { ...click, rawType: "screenshot", t: 44 })
    ).toBe(true);
    for (const change of [
      { sid: "previous" },
      { tabId: 2 },
      { t: 9 },
      { t: 41 },
      { t: NaN },
      { source: "cdp" as const }
    ]) {
      expect(shouldAllowStopDrainContentEvent(session, { ...click, ...change })).toBe(false);
    }
  });
  it("honors capture policy origin-change stops outside activeTab builds", () => {
    expect(
      shouldStopForCaptureScopeOriginChange({
        scopeOrigin: "https://app.example",
        nextOrigin: "https://admin.example",
        stopOnOriginChange: true,
        activeTabScopedBuild: false
      })
    ).toBe(true);
  });

  it("continues same-origin navigations", () => {
    expect(
      shouldStopForCaptureScopeOriginChange({
        scopeOrigin: "https://app.example",
        nextOrigin: "https://app.example",
        stopOnOriginChange: true,
        activeTabScopedBuild: true
      })
    ).toBe(false);
  });

  it("keeps tab-scoped captures active when origin-change stops are disabled", () => {
    expect(
      shouldStopForCaptureScopeOriginChange({
        scopeOrigin: "https://app.example",
        nextOrigin: "https://admin.example",
        stopOnOriginChange: false,
        activeTabScopedBuild: true
      })
    ).toBe(false);
  });

  it("keeps tab-scoped captures active on opaque navigations when origin-change stops are disabled", () => {
    expect(
      shouldStopForCaptureScopeOriginChange({
        scopeOrigin: "https://app.example",
        nextOrigin: null,
        stopOnOriginChange: false,
        activeTabScopedBuild: true
      })
    ).toBe(false);
  });

  it("stops tab-scoped captures when enterprise policy rejects the next origin", () => {
    expect(
      shouldStopForEnterpriseOriginPolicy({
        nextOrigin: "https://blocked.example",
        isEnterpriseOriginAllowed: (origin) => origin !== "https://blocked.example"
      })
    ).toBe(true);
  });

  it("continues tab-scoped captures when enterprise policy allows the next origin", () => {
    expect(
      shouldStopForEnterpriseOriginPolicy({
        nextOrigin: "https://app.example",
        isEnterpriseOriginAllowed: (origin) => origin === "https://app.example"
      })
    ).toBe(false);
  });

  it("keeps tab-scoped captures active on opaque navigations for enterprise policy", () => {
    expect(
      shouldStopForEnterpriseOriginPolicy({
        nextOrigin: null,
        isEnterpriseOriginAllowed: () => false
      })
    ).toBe(false);
  });
});
