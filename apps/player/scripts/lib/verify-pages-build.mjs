import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const assets = ["index.html", "main.js", "styles.css", "examples/save-503.webblackbox"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function readPagesBuildDigests(directory) {
  return Promise.all(
    assets.map(async (file) => ({ file, digest: sha256(await readFile(join(directory, file))) }))
  );
}

export async function waitForPagesBuild(
  siteUrl,
  digests,
  { timeoutMs = 600_000, intervalMs = 5_000 } = {}
) {
  const base = new URL(siteUrl);
  if (!base.pathname.endsWith("/") && !base.pathname.endsWith("/index.html")) base.pathname += "/";
  const deadline = Date.now() + timeoutMs;
  let failures = [];
  while (Date.now() < deadline) {
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now())));
    const results = await Promise.allSettled(
      digests.map(async ({ file, digest }) => {
        const url = file === "index.html" ? base : new URL(file, base);
        const response = await fetch(url, { signal, cache: "no-store" });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        const received = sha256(Buffer.from(await response.arrayBuffer()));
        if (received !== digest) throw new Error(`expected ${digest}, received ${received}`);
      })
    );
    failures = results.flatMap((result, i) =>
      result.status === "rejected" ? [`${digests[i].file}: ${result.reason}`] : []
    );
    if (failures.length === 0) return;
    if (Date.now() + intervalMs >= deadline) break;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for the Pages build at ${siteUrl}. ${failures.join(", ")}`);
}
