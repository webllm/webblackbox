import { EventEmitter } from "node:events";

import { afterEach, expect, it, vi } from "vitest";

import { terminateChromeProcess } from "../../scripts/lib/chrome-process.mjs";

afterEach(() => vi.useRealTimers());

function chromeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: vi.fn(() => {
      child.killed = true;
      return true;
    })
  });
  return child;
}

it("waits for exit and removes the fallback timer on a clean shutdown", async () => {
  vi.useFakeTimers();
  const child = chromeChild();
  const done = terminateChromeProcess(child);
  child.exitCode = 0;
  child.emit("exit");
  await done;
  await terminateChromeProcess(child);
  expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
  expect(vi.getTimerCount()).toBe(0);
  expect(child.listenerCount("exit")).toBe(0);
});

it("escalates if Chrome accepted SIGTERM but is still running", async () => {
  vi.useFakeTimers();
  const child = chromeChild();
  const done = terminateChromeProcess(child);
  expect(child.killed).toBe(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  child.signalCode = "SIGKILL";
  child.emit("exit");
  await done;
  expect(vi.getTimerCount()).toBe(0);
  expect(child.listenerCount("exit")).toBe(0);
});
