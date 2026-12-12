import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CAPTURE_POLICY,
  DEFAULT_RECORDER_CONFIG,
  type RecorderConfig
} from "@webblackbox/protocol";
import type { RawRecorderEvent } from "@webblackbox/recorder";

import { materializeLiteRawEvent, shouldMaterializeLiteRawEvent } from "./lite-materializer.js";

function createRawEvent(rawType: string, payload: Record<string, unknown>): RawRecorderEvent {
  return {
    source: "content",
    rawType,
    tabId: 7,
    sid: "S-test",
    t: 1,
    mono: 1,
    payload
  };
}

function cloneConfig(): RecorderConfig {
  return {
    ...DEFAULT_RECORDER_CONFIG,
    sampling: {
      ...DEFAULT_RECORDER_CONFIG.sampling
    },
    redaction: {
      ...DEFAULT_RECORDER_CONFIG.redaction,
      redactHeaders: [...DEFAULT_RECORDER_CONFIG.redaction.redactHeaders],
      redactCookieNames: [...DEFAULT_RECORDER_CONFIG.redaction.redactCookieNames],
      redactBodyPatterns: [...DEFAULT_RECORDER_CONFIG.redaction.redactBodyPatterns],
      blockedSelectors: [...DEFAULT_RECORDER_CONFIG.redaction.blockedSelectors]
    },
    sitePolicies: [...DEFAULT_RECORDER_CONFIG.sitePolicies]
  };
}

describe("lite-materializer", () => {
  it("detects which raw events need lite materialization", () => {
    expect(
      shouldMaterializeLiteRawEvent(
        createRawEvent("screenshot", {
          dataUrl: "data:image/png;base64,AA=="
        })
      )
    ).toBe(true);

    expect(
      shouldMaterializeLiteRawEvent(
        createRawEvent("networkBody", {
          reqId: "R-1",
          body: "ok"
        })
      )
    ).toBe(true);

    expect(
      shouldMaterializeLiteRawEvent({
        ...createRawEvent("screenshot", {
          dataUrl: "data:image/png;base64,AA=="
        }),
        source: "cdp"
      })
    ).toBe(false);

    expect(
      shouldMaterializeLiteRawEvent(
        createRawEvent("networkBody", {
          reqId: "R-1"
        })
      )
    ).toBe(false);
  });

  it("rejects disabled and unverified masked frames before writing bytes", async () => {
    const config = cloneConfig();
    const putBlob = vi.fn(async () => "shot");
    const event = createRawEvent("screenshot", { dataUrl: "data:image/png;base64,AA==" });
    expect(await materializeLiteRawEvent(event, { config, putBlob })).toBeNull();
    config.capturePolicy = {
      ...DEFAULT_CAPTURE_POLICY,
      categories: { ...DEFAULT_CAPTURE_POLICY.categories, screenshots: "masked" }
    };
    expect(await materializeLiteRawEvent(event, { config, putBlob })).toBeNull();
    expect(putBlob).not.toHaveBeenCalled();
    await materializeLiteRawEvent({ ...event, screenshotMasked: true }, { config, putBlob });
    expect(putBlob).toHaveBeenCalledTimes(1);
  });

  it("materializes screenshot data-url payloads into blob references", async () => {
    const putBlobCalls: Array<{ mime: string; bytes: Uint8Array }> = [];

    const rawEvent = createRawEvent("screenshot", {
      dataUrl: `data:image/png;base64,${Buffer.from([1, 2, 3, 4]).toString("base64")}`,
      w: 640,
      h: 360,
      reason: "start"
    });

    const config = cloneConfig();
    config.capturePolicy = {
      ...DEFAULT_CAPTURE_POLICY,
      categories: { ...DEFAULT_CAPTURE_POLICY.categories, screenshots: "allow" }
    };
    const result = await materializeLiteRawEvent(rawEvent, {
      config,
      putBlob: async (mime, bytes) => {
        putBlobCalls.push({ mime, bytes });
        return "hash-shot";
      }
    });

    expect(putBlobCalls).toHaveLength(1);
    expect(putBlobCalls[0]?.mime).toBe("image/png");
    expect(putBlobCalls[0]?.bytes.byteLength).toBe(4);
    expect(result?.payload).toMatchObject({
      shotId: "hash-shot",
      format: "png",
      w: 640,
      h: 360,
      reason: "start",
      size: 4
    });
  });

  it("materializes network bodies with redaction and byte caps", async () => {
    const config = cloneConfig();
    config.sampling.bodyCaptureMaxBytes = 4 * 1024;

    const putBlobCalls: Array<{ mime: string; text: string; bytes: Uint8Array }> = [];
    const body = `token=secret-token&mode=lite&chunk=${"x".repeat(6000)}`;

    const rawEvent = createRawEvent("networkBody", {
      reqId: "R-2",
      url: "https://example.test/api/login",
      mimeType: "application/x-www-form-urlencoded",
      encoding: "utf8",
      body,
      size: new TextEncoder().encode(body).byteLength
    });

    const result = await materializeLiteRawEvent(rawEvent, {
      config,
      putBlob: async (mime, bytes) => {
        putBlobCalls.push({
          mime,
          text: new TextDecoder().decode(bytes),
          bytes
        });
        return "hash-body";
      }
    });

    expect(result).not.toBeNull();
    expect(putBlobCalls).toHaveLength(1);
    expect(putBlobCalls[0]?.mime).toBe("application/x-www-form-urlencoded");
    expect(putBlobCalls[0]?.text).toContain("[REDACTED]");
    expect(putBlobCalls[0]?.bytes.byteLength).toBeLessThanOrEqual(4 * 1024);
    expect(putBlobCalls[0]?.bytes.byteLength).toBeLessThan(
      new TextEncoder().encode(body).byteLength
    );
    expect(result?.payload).toMatchObject({
      reqId: "R-2",
      requestId: "R-2",
      contentHash: "hash-body",
      redacted: true,
      truncated: true
    });
  });

  it("respects site policy deny rules for body capture", async () => {
    const config = cloneConfig();
    config.sitePolicies = [
      {
        originPattern: "https://example.test",
        mode: "lite",
        enabled: true,
        allowBodyCapture: false,
        bodyMimeAllowlist: [],
        pathAllowlist: [],
        pathDenylist: []
      }
    ];

    const result = await materializeLiteRawEvent(
      createRawEvent("networkBody", {
        reqId: "R-3",
        url: "https://example.test/api/private",
        mimeType: "application/json",
        encoding: "utf8",
        body: '{"token":"abc"}',
        size: 15
      }),
      {
        config,
        putBlob: async () => "unused"
      }
    );

    expect(result).toBeNull();
  });

  it("drops localStorage entry samples during materialization", async () => {
    const putBlob = vi.fn(async () => "unused");

    const result = await materializeLiteRawEvent(
      createRawEvent("localStorageSnapshot", {
        count: 1,
        entries: {
          token: {
            length: 19,
            sample: "storage-secret-token"
          }
        }
      }),
      {
        config: cloneConfig(),
        putBlob
      }
    );

    expect(putBlob).not.toHaveBeenCalled();
    expect(result?.payload).toMatchObject({
      count: 1,
      mode: "counts-only",
      redacted: true
    });
    expect(result?.payload).not.toHaveProperty("hash");
    expect(JSON.stringify(result)).not.toContain("storage-secret-token");
  });

  it("drops cookie and IndexedDB names during materialization", async () => {
    const putBlob = vi.fn(async () => "unused");
    const context = {
      config: cloneConfig(),
      putBlob
    };

    const cookieResult = await materializeLiteRawEvent(
      createRawEvent("cookieSnapshot", {
        names: ["sessionSecret", "tenant-cookie"],
        count: 2
      }),
      context
    );
    const idbResult = await materializeLiteRawEvent(
      createRawEvent("indexedDbSnapshot", {
        databaseNames: ["customer-secret-db"],
        count: 1
      }),
      context
    );

    expect(putBlob).not.toHaveBeenCalled();
    expect(cookieResult?.payload).toMatchObject({
      count: 2,
      mode: "counts-only",
      redacted: true
    });
    expect(idbResult?.payload).toMatchObject({
      count: 1,
      mode: "counts-only",
      redacted: true
    });
    expect(JSON.stringify(cookieResult)).not.toContain("sessionSecret");
    expect(JSON.stringify(idbResult)).not.toContain("customer-secret-db");
  });

  it("treats a zero body-capture budget as disabled", async () => {
    const config = cloneConfig();
    config.sampling.bodyCaptureMaxBytes = 0;

    const result = await materializeLiteRawEvent(
      createRawEvent("networkBody", {
        reqId: "R-4",
        url: "https://example.test/api/private",
        mimeType: "application/json",
        encoding: "utf8",
        body: '{"token":"abc"}',
        size: 15
      }),
      {
        config,
        putBlob: async () => "unused"
      }
    );

    expect(result).toBeNull();
  });
});
