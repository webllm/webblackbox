import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readPagesBuildDigests, waitForPagesBuild } from "./verify-pages-build.mjs";

const build = {
  "index.html": "<title>WebBlackbox Player</title>",
  "main.js": "window.version = 2;",
  "styles.css": "main { color: blue; }",
  "examples/save-503.webblackbox": Buffer.from([80, 75, 0, 255])
};
let directory, server, siteUrl, digests;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pages-verify-"));
  await mkdir(join(directory, "examples"));
  await Promise.all(
    Object.entries(build).map(([file, body]) => writeFile(join(directory, file), body))
  );
  digests = await readPagesBuildDigests(directory);
  server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  siteUrl = `http://127.0.0.1:${server.address().port}/webblackbox`;
});

afterEach(async () => {
  const close = once(server, "close");
  server.close();
  server.closeAllConnections();
  await close;
  await rm(directory, { recursive: true, force: true });
});

it("rejects an old bundle and a successful HTML fallback for a missing example", async () => {
  server.on("request", (request, response) => {
    const file = request.url.slice("/webblackbox/".length) || "index.html";
    response.end(
      file === "main.js"
        ? "window.version = 1;"
        : file.startsWith("examples/")
          ? build["index.html"]
          : build[file]
    );
  });
  await expect(
    waitForPagesBuild(siteUrl, digests, { timeoutMs: 15_000, intervalMs: 15_000 })
  ).rejects.toThrow(/main\.js: .*expected .*examples\/save-503\.webblackbox: .*expected/);
});

it("rechecks the full subpath until the example and all other assets match in one pass", async () => {
  const attempts = new Map();
  server.on("request", (request, response) => {
    const file = request.url.replace(/^\/webblackbox\//, "") || "index.html";
    const attempt = (attempts.get(file) ?? 0) + 1;
    attempts.set(file, attempt);
    if (file.startsWith("examples/") && attempt === 1) response.writeHead(404).end();
    else if (file === "styles.css" && attempt === 2) response.end("old stylesheet");
    else response.end(build[file]);
  });
  await waitForPagesBuild(siteUrl + "/", digests, { timeoutMs: 15_000, intervalMs: 10 });
  expect(Object.fromEntries(attempts)).toEqual(
    Object.fromEntries(Object.keys(build).map((file) => [file, 3]))
  );
});
