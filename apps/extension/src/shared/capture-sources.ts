import type { CaptureMode, CapturePolicy } from "@webblackbox/protocol";

export function usesPageDiagnostics(mode?: CaptureMode, policy?: CapturePolicy): boolean {
  return mode === "lite" || (mode === "full" && policy?.categories.cdp === "off");
}
