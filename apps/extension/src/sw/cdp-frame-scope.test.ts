import { expect, it } from "vitest";
import { CdpFrameScope } from "./cdp-frame-scope.js";

it("filters root-session events using the originating frame, request and JS context", () => {
  const scope = new CdpFrameScope();
  scope.initialize({ frame: { id: "top" }, childFrames: [{ frame: { id: "nested" } }] });
  const send = (method: string, params: unknown, sessionId?: string) =>
    scope.accepts({ tabId: 1, method, params, sessionId });
  expect(send("Network.requestWillBeSent", { requestId: "a", frameId: "top" })).toBe(true);
  expect(send("Network.requestWillBeSent", { requestId: "b", frameId: "nested" })).toBe(false);
  expect(send("Network.loadingFinished", { requestId: "b" })).toBe(false);
  expect(send("Network.loadingFinished", { requestId: "a" })).toBe(true);
  expect(
    send("Runtime.executionContextCreated", { context: { id: 3, auxData: { frameId: "top" } } })
  ).toBe(true);
  expect(send("Runtime.consoleAPICalled", { executionContextId: 3 })).toBe(true);
  expect(send("Runtime.consoleAPICalled", { executionContextId: 4 })).toBe(false);
  expect(send("Runtime.exceptionThrown", { exceptionDetails: {} })).toBe(false);
  expect(send("Page.frameNavigated", { frame: { id: "nested", parentId: "top" } })).toBe(false);
  expect(send("Runtime.consoleAPICalled", { executionContextId: 3 }, "child-session")).toBe(false);
});
