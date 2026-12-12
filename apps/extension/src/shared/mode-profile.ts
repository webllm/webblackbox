import {
  DEFAULT_CAPTURE_POLICY,
  type CaptureMode,
  type CapturePolicy,
  type RecorderConfig
} from "@webblackbox/protocol";

export type ModeProductProfile = {
  label: string;
  summary: string;
  signals: string;
  heavyCapture: string;
};

export const MODE_PRODUCT_PROFILES: Record<CaptureMode, ModeProductProfile> = {
  lite: {
    label: "Lite",
    summary:
      "Lightweight page events and network metadata. The store build captures page fetch and XHR requests.",
    signals:
      "click / input / scroll / pointer samples / mutation summary / request status and timing",
    heavyCapture:
      "idle screenshots disabled by default, runtime DOM snapshots stay summary-only, page-side response-body capture disabled"
  },
  full: {
    label: "Full",
    summary:
      "Optional tab recording with page diagnostics in the store build and CDP diagnostics in the developer build.",
    signals: "interactions, network metadata, and runtime errors",
    heavyCapture:
      "store screenshots use the page DOM, developer builds can capture browser screenshots and capped response bodies"
  }
};

export function applyModeProductBoundary(
  mode: CaptureMode,
  config: RecorderConfig
): RecorderConfig {
  const next: RecorderConfig = {
    ...config,
    mode,
    freezeOnNetworkFailure: false,
    freezeOnLongTaskSpike: false,
    sampling: {
      ...config.sampling
    }
  };

  if (mode === "lite") {
    next.sampling.bodyCaptureMaxBytes = 0;
  }

  if (mode === "full") {
    next.capturePolicy = applyFullModeCapturePolicy(config.capturePolicy);
  }

  return next;
}

export function shouldInjectPageHooksForMode(mode: CaptureMode): boolean {
  return mode === "lite" || mode === "full";
}

function applyFullModeCapturePolicy(policy: CapturePolicy | undefined): CapturePolicy {
  const basePolicy = policy ?? DEFAULT_CAPTURE_POLICY;

  return {
    ...basePolicy,
    mode: basePolicy.mode === "lab" ? "lab" : "debug",
    unmaskPolicySource:
      basePolicy.unmaskPolicySource === "none"
        ? "extension-managed"
        : basePolicy.unmaskPolicySource,
    categories: {
      ...basePolicy.categories,
      screenshots: "allow",
      screenRecordings: basePolicy.categories.screenRecordings,
      cdp: basePolicy.categories.cdp === "full" ? "full" : "safe-subset"
    }
  };
}

/** Resolve capabilities after enterprise caps, before persisting the effective policy. */
export function applyCaptureCapabilities(
  config: RecorderConfig,
  permissions: readonly string[]
): RecorderConfig {
  const policy = config.capturePolicy ?? DEFAULT_CAPTURE_POLICY;
  if (config.mode === "lite" && permissions.includes("webRequest")) return config;
  if (config.mode === "full" && permissions.includes("debugger") && policy.categories.cdp !== "off")
    return config;
  return {
    ...config,
    sampling: { ...config.sampling, bodyCaptureMaxBytes: 0 },
    capturePolicy: {
      ...policy,
      categories: { ...policy.categories, cdp: "off", network: "metadata" }
    }
  };
}
