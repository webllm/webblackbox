// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type PortMessageHandler = (message: unknown) => void;
const EXPORT_PRIVACY_WARNING = {
  findingCount: 1,
  summary: "jwt in event:E-2",
  findings: [
    {
      kind: "jwt",
      path: "event:E-2",
      matchCount: 1
    }
  ]
};

class FakePort {
  readonly postMessage = vi.fn();
  private readonly messageHandlers = new Set<PortMessageHandler>();

  readonly onMessage = {
    addListener: (handler: PortMessageHandler): void => {
      this.messageHandlers.add(handler);
    },
    removeListener: (handler: PortMessageHandler): void => {
      this.messageHandlers.delete(handler);
    }
  };

  readonly onDisconnect = {
    addListener: (): void => {
      void 0;
    },
    removeListener: (): void => {
      void 0;
    }
  };

  emit(message: unknown): void {
    for (const handler of this.messageHandlers) {
      handler(message);
    }
  }
}

function installChromeStub(port: FakePort): void {
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    writable: true,
    value: {
      runtime: {
        connect: vi.fn(() => port)
      }
    }
  });
}

async function flushSessions(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function importSessionsModule(): Promise<void> {
  vi.resetModules();
  await import("./index.js");
  await flushSessions();
}

describe("sessions page rendering", () => {
  beforeEach(() => {
    document.body.innerHTML = `<main id="sessions-root"></main>`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, "chrome");
    document.body.innerHTML = "";
  });

  it("renders stored note and tag text without turning them into DOM", async () => {
    const port = new FakePort();
    installChromeStub(port);

    await importSessionsModule();

    const hostileText = `</textarea><button id="pwned">x</button>`;
    port.emit({
      kind: "sw.session-list",
      sessions: [
        {
          sid: "sid-1",
          tabId: 7,
          mode: "lite",
          startedAt: Date.now(),
          active: true,
          note: hostileText,
          tags: [hostileText]
        }
      ]
    });
    await flushSessions();

    const noteInput = document.querySelector<HTMLTextAreaElement>("[data-annotate-note]");
    const tagInput = document.querySelector<HTMLInputElement>("[data-annotate-tags]");
    const noteText = document.querySelector<HTMLElement>(".wb-session-card__note");
    const tagChip = document.querySelector<HTMLElement>(".wb-chip--tag");

    expect(noteInput?.value).toBe(hostileText);
    expect(tagInput?.value).toBe(hostileText);
    expect(noteText?.textContent).toBe(hostileText);
    expect(tagChip?.textContent).toBe(`#${hostileText}`);
    expect(document.getElementById("pwned")).toBeNull();
  });

  it("exports without encryption when the passphrase prompt is left empty", async () => {
    const port = new FakePort();
    installChromeStub(port);

    await importSessionsModule();

    port.emit({
      kind: "sw.session-list",
      sessions: [
        {
          sid: "sid-export",
          tabId: 7,
          mode: "lite",
          startedAt: Date.now(),
          active: false
        }
      ]
    });
    await flushSessions();

    document.querySelector<HTMLButtonElement>("button[data-export]")?.click();
    await flushSessions();

    document.querySelector<HTMLButtonElement>("[data-passphrase-submit]")?.click();
    await flushSessions();

    expect(port.postMessage).toHaveBeenCalledWith({
      kind: "ui.export",
      sid: "sid-export",
      saveAs: false
    });

    port.postMessage.mockClear();
    document.querySelector<HTMLButtonElement>("button[data-export]")?.click();
    await flushSessions();

    const passphraseInput = document.querySelector<HTMLInputElement>("#wb-passphrase-input");

    if (!passphraseInput) {
      throw new Error("missing passphrase input");
    }

    passphraseInput.value = " session-secret ";
    passphraseInput.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLButtonElement>("[data-passphrase-submit]")?.click();
    await flushSessions();

    expect(port.postMessage).toHaveBeenCalledWith({
      kind: "ui.export",
      sid: "sid-export",
      passphrase: " session-secret ",
      saveAs: false
    });
  });

  it("shows failed or trimmed exports and allows retrying with a larger limit", async () => {
    const port = new FakePort();
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    installChromeStub(port);
    await importSessionsModule();
    port.emit({
      kind: "sw.session-list",
      sessions: [{ sid: "retry", tabId: 1, startedAt: Date.now(), mode: "lite", active: false }]
    });
    const request = async (mb: number) => {
      document.querySelector<HTMLButtonElement>("button[data-export]")!.click();
      document.querySelector<HTMLInputElement>("#wb-export-size")!.value = String(mb);
      document.querySelector<HTMLButtonElement>("[data-passphrase-submit]")!.click();
      await flushSessions();
      expect(port.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sid: "retry",
          policy: { maxArchiveBytes: mb * 1024 ** 2 }
        })
      );
    };
    await request(1);
    port.emit({
      kind: "sw.export-status",
      sid: "retry",
      ok: false,
      error: "Increase the archive size limit."
    });
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("Increase the archive size limit"));
    await request(40);
    port.emit({
      kind: "sw.export-status",
      sid: "retry",
      ok: true,
      sizeTrimmed: { eventCount: 5, tStart: 1000, tEnd: 5000 }
    });
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("Saved 5 events"));
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("session was kept"));
  });

  it("can explicitly exclude video while keeping a custom time range", async () => {
    const port = new FakePort();
    installChromeStub(port);
    await importSessionsModule();
    port.emit({
      kind: "sw.session-list",
      sessions: [{ sid: "video", tabId: 1, startedAt: Date.now(), mode: "full", active: false }]
    });
    document.querySelector<HTMLButtonElement>("button[data-export]")!.click();
    document.querySelector<HTMLInputElement>("#wb-export-minutes")!.value = "1";
    document.querySelector<HTMLInputElement>("#wb-export-recording")!.click();
    document.querySelector<HTMLButtonElement>("[data-passphrase-submit]")!.click();
    await flushSessions();
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sid: "video",
        policy: { recentWindowMs: 60_000, includeScreenRecordings: false }
      })
    );
  });

  it("alerts when an exported session has privacy findings", async () => {
    const port = new FakePort();
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    installChromeStub(port);

    await importSessionsModule();

    port.emit({
      kind: "sw.export-status",
      sid: "sid-export",
      ok: true,
      fileName: "sid-export.webblackbox",
      privacyWarning: EXPORT_PRIVACY_WARNING
    });
    await flushSessions();

    expect(alertSpy).toHaveBeenCalledWith(
      "Export completed, but the privacy scanner found 1 possible sensitive item(s): jwt in event:E-2. Review the archive before sharing."
    );
  });
});
