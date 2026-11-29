import type { WebBlackboxEvent } from "./types.js";

export function eventTimeBounds(events: readonly Pick<WebBlackboxEvent, "t" | "mono">[]) {
  const first = events[0];
  const bounds = {
    bounds: "extrema" as const,
    tStart: first?.t ?? 0,
    tEnd: first?.t ?? 0,
    monoStart: first?.mono ?? 0,
    monoEnd: first?.mono ?? 0
  };
  for (const event of events) {
    bounds.tStart = Math.min(bounds.tStart, event.t);
    bounds.tEnd = Math.max(bounds.tEnd, event.t);
    bounds.monoStart = Math.min(bounds.monoStart, event.mono);
    bounds.monoEnd = Math.max(bounds.monoEnd, event.mono);
  }
  return bounds;
}
