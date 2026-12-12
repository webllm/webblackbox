import type { CdpRouter } from "@webblackbox/cdp-router";

type ChildRouter = Pick<CdpRouter, "enableBaseline" | "enableAutoAttach" | "send">;

/** A transient worker may exit while Chrome still owes a debugger response.
 * Never serialize its initialization with recording writes or session stop. */
export function createChildCdpSessions(router: ChildRouter, tabId: number, timeoutMs: number) {
  const sessions = new Map<string, AbortController>();

  function detach(sessionId: string): void {
    sessions.get(sessionId)?.abort();
    sessions.delete(sessionId);
  }

  async function enable(sessionId: string, signal: AbortSignal): Promise<void> {
    await router.enableBaseline(tabId, sessionId, signal);
    if (signal.aborted) return;
    await router.enableAutoAttach(tabId, undefined, sessionId);
    for (const method of ["DOMStorage.enable", "Performance.enable"]) {
      if (signal.aborted) return;
      await router.send({ tabId, sessionId }, method).catch(() => undefined);
    }
  }

  return {
    attach(sessionId: string): void {
      if (sessions.has(sessionId)) return;
      const controller = new AbortController();
      sessions.set(sessionId, controller);
      const cancel = () => {
        if (sessions.get(sessionId) === controller) detach(sessionId);
      };
      const timer = setTimeout(cancel, timeoutMs);
      const clear = () => clearTimeout(timer);
      controller.signal.addEventListener("abort", clear, { once: true });
      void enable(sessionId, controller.signal).catch(cancel).finally(clear);
    },
    detach,
    dispose(): void {
      for (const id of sessions.keys()) detach(id);
    }
  };
}
