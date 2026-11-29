import type { RawCdpEvent } from "@webblackbox/cdp-router";

export type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Chrome delivers same-process iframe events on the root debugger session. */
export class CdpFrameScope {
  private root?: string;
  private readonly children = new Set<string>();
  private readonly requests = new Set<string>();
  private readonly contexts = new Set<number>();

  public initialize(tree: FrameTree): void {
    this.root = tree.frame.id;
    const visit = (node: FrameTree) => {
      this.children.add(node.frame.id);
      node.childFrames?.forEach(visit);
    };
    tree.childFrames?.forEach(visit);
  }

  public accepts(event: RawCdpEvent): boolean {
    if (event.sessionId || !this.root) return false;
    const p = record(event.params),
      method = event.method;
    if (method === "Page.frameAttached" && typeof p.frameId === "string")
      this.children.add(p.frameId);
    if (method === "Page.frameDetached" && typeof p.frameId === "string")
      this.children.delete(p.frameId);
    if (method === "Page.frameNavigated") {
      const frame = record(p.frame);
      if (frame.parentId) {
        if (typeof frame.id === "string") this.children.add(frame.id);
        return false;
      }
      if (typeof frame.id === "string") this.root = frame.id;
      return true;
    }
    if (method === "Runtime.executionContextsCleared") this.contexts.clear();
    if (method === "Runtime.executionContextDestroyed" && typeof p.executionContextId === "number")
      this.contexts.delete(p.executionContextId);
    if (method === "Runtime.executionContextCreated") {
      const ctx = record(p.context);
      if (typeof ctx.id === "number" && record(ctx.auxData).frameId === this.root)
        this.contexts.add(ctx.id);
    }
    if (method.startsWith("Network.") && typeof p.requestId === "string") {
      const id = p.requestId;
      if (method === "Network.requestWillBeSent" || method === "Network.webSocketCreated") {
        this.requests.delete(id);
        if (p.frameId === this.root || (!p.frameId && !this.children.size)) this.requests.add(id);
      }
      const allowed = this.requests.has(id) && (!p.frameId || p.frameId === this.root);
      if (
        method === "Network.loadingFinished" ||
        method === "Network.loadingFailed" ||
        method === "Network.webSocketClosed"
      )
        this.requests.delete(id);
      return allowed;
    }
    if (p.frameId) return p.frameId === this.root;
    const context = p.executionContextId ?? record(p.exceptionDetails).executionContextId;
    if (typeof context === "number") return this.contexts.has(context);
    if (
      this.children.size &&
      (method === "Log.entryAdded" ||
        method === "Runtime.consoleAPICalled" ||
        method === "Runtime.exceptionThrown")
    )
      return false;
    return !method.startsWith("Target.");
  }
}
