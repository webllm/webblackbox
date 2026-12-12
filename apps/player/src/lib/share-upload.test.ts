import { describe, expect, it } from "vitest";
import { shareScanStatus } from "./share-upload.js";

describe("share preflight", () => {
  it("only accepts an explicit pre-encryption pass", () => {
    expect(shareScanStatus({ status: "passed", preEncryption: true })).toBe("passed");
    expect(shareScanStatus({ status: "blocked", preEncryption: true })).toBe("blocked");
    expect(shareScanStatus({ status: "passed", preEncryption: false })).toBe("unknown");
    expect(shareScanStatus({ status: "unknown", preEncryption: true })).toBe("unknown");
    expect(shareScanStatus()).toBe("unknown");
  });
});
