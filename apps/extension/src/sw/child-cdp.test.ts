import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CdpRouter } from "@webblackbox/cdp-router";

import { createChildCdpSessions } from "./child-cdp.js";

describe("child CDP sessions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fixture() {
    const enableBaseline = vi.fn<CdpRouter["enableBaseline"]>().mockResolvedValue(undefined);
    const enableAutoAttach = vi.fn(async () => {});
    const send = vi.fn(async () => {
      throw new Error("Optional domain unavailable");
    });
    const sessions = createChildCdpSessions({ enableBaseline, enableAutoAttach, send }, 7, 5000);
    return { sessions, enableBaseline, enableAutoAttach, send };
  }

  it("does not wait for a stalled worker before enabling another child", async () => {
    const { sessions, enableBaseline, enableAutoAttach, send } = fixture();
    enableBaseline.mockImplementationOnce(() => new Promise(() => {}));
    expect(sessions.attach("worker")).toBeUndefined();
    sessions.attach("worker");
    sessions.attach("frame");
    await vi.advanceTimersByTimeAsync(0);
    expect(enableBaseline).toHaveBeenCalledTimes(2);
    expect(enableAutoAttach).toHaveBeenCalledWith(7, undefined, "frame");
    expect(send).toHaveBeenCalledWith({ tabId: 7, sessionId: "frame" }, "Performance.enable");
    sessions.detach("worker");
    expect(enableBaseline.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["detach", "timeout", "stop"])("ignores delayed replies after %s", async (reason) => {
    const { sessions, enableBaseline, enableAutoAttach, send } = fixture();
    let reply!: () => void;
    enableBaseline.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        })
    );
    sessions.attach("worker");
    if (reason === "detach") sessions.detach("worker");
    else if (reason === "stop") sessions.dispose();
    else await vi.advanceTimersByTimeAsync(5000);
    expect(enableBaseline.mock.calls[0]?.[2]?.aborted).toBe(true);
    reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(enableAutoAttach).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a replacement session when the old initialization rejects", async () => {
    const { sessions, enableBaseline, enableAutoAttach } = fixture();
    let reject!: (error: Error) => void;
    enableBaseline.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        })
    );
    sessions.attach("frame");
    sessions.detach("frame");
    sessions.attach("frame");
    reject(new Error("target closed"));
    await vi.advanceTimersByTimeAsync(0);
    sessions.attach("frame");
    expect(enableBaseline).toHaveBeenCalledTimes(2);
    expect(enableAutoAttach).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
