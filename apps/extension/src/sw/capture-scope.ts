import type { RawRecorderEvent } from "@webblackbox/recorder";

export type CaptureScopeOriginChangeInput = {
  scopeOrigin: string | null;
  nextOrigin: string | null;
  stopOnOriginChange: boolean;
  activeTabScopedBuild: boolean;
};

export type CaptureScopeEnterpriseOriginPolicyInput = {
  nextOrigin: string | null;
  isEnterpriseOriginAllowed: (origin: string) => boolean;
};

export function shouldStopForCaptureScopeOriginChange(
  input: CaptureScopeOriginChangeInput
): boolean {
  if (!input.stopOnOriginChange) {
    return false;
  }

  if (!input.scopeOrigin) {
    return false;
  }

  return input.nextOrigin !== input.scopeOrigin;
}

export function shouldStopForEnterpriseOriginPolicy(
  input: CaptureScopeEnterpriseOriginPolicyInput
): boolean {
  if (!input.nextOrigin) {
    return false;
  }

  return !input.isEnterpriseOriginAllowed(input.nextOrigin);
}

const STOP_DRAIN_CONTENT_RAW_TYPES = new Set([
  "snapshot",
  "localStorageSnapshot",
  "indexedDbSnapshot",
  "cookieSnapshot",
  "screenshot"
]);

export function shouldAllowStopDrainContentEvent(
  session: { sid: string; tabId: number; startedAt: number; stopRequestedAt?: number },
  event: RawRecorderEvent
): boolean {
  return (
    event.source === "content" &&
    event.sid === session.sid &&
    event.tabId === session.tabId &&
    session.stopRequestedAt !== undefined &&
    Number.isFinite(event.t) &&
    event.t >= session.startedAt &&
    (event.t <= session.stopRequestedAt || STOP_DRAIN_CONTENT_RAW_TYPES.has(event.rawType))
  );
}
