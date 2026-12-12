import {
  INJECTED_CAPTURE_CONFIG_EVENT,
  installInjectedLiteCaptureHooks,
  type InjectedCaptureConfig
} from "webblackbox/injected-hooks";

// Only the isolated content script can read the extension manifest. Wait for
// its first status so we never install a second network source in dev builds.
window.addEventListener(
  INJECTED_CAPTURE_CONFIG_EVENT,
  (event) => {
    const detail = (event as CustomEvent<InjectedCaptureConfig & { captureNetwork?: boolean }>)
      .detail;
    if (!detail?.active) return;
    installInjectedLiteCaptureHooks({
      active: true,
      bodyCaptureMaxBytes: 0,
      capturePolicy: detail.capturePolicy,
      captureNetwork: detail.captureNetwork === true
    });
  },
  { once: true }
);
