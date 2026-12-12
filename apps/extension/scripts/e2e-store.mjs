import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import JSZip from "jszip";

import { WebBlackboxPlayer } from "../../../packages/player-sdk/dist/index.js";
import { distDir, packageJsonPath } from "./lib/extension-build.mjs";

const chrome = process.env.WB_E2E_CHROME_BIN;
assert(chrome, "Set WB_E2E_CHROME_BIN to Chrome for Testing.");
const root = await mkdtemp(join(tmpdir(), "webblackbox-store-"));
const extension = join(root, "extension");
const downloads = join(root, "downloads");
const server = createServer((request, response) => {
  if (request.url.startsWith("/api/")) {
    response.writeHead(503, { "Content-Type": "text/plain" });
    response.end("private-response-marker");
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end(`<!doctype html><title>Store smoke</title>
    <button onclick="save()">Save</button>
    <a href="/next"><span>Next</span></a>
    <script>
      function save() {
        console.error("private-exception-marker");
        fetch("/api/save?note=private-query-marker", {
          method: "POST", headers: { "X-Example": "private-header-marker" },
          body: "private-body-marker"
        }).then(r => document.body.dataset.fetch = r.status);
        const xhr = new XMLHttpRequest();
        xhr.open("GET", "/api/check?note=private-query-marker");
        xhr.onload = () => document.body.dataset.xhr = xhr.status;
        xhr.send();
        throw new Error("private-exception-marker");
      }
    </script>`);
});

// A pipe permits loading the actual store ZIP and granting activeTab with
// Extensions.triggerAction. Never attach a debugger to the extension worker.
const browser = spawn(
  chrome,
  [
    "--headless",
    // Hosted Ubuntu runners cannot initialize the sandbox in Chrome for Testing.
    // Match the full-chain test flags only for this disposable CI browser.
    ...(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"
      ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
      : []),
    "--log-level=3",
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    "--user-data-dir=" + join(root, "profile"),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "about:blank"
  ],
  { stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"] }
);
const pending = new Map();
let sequence = 0;
let buffer = "";
browser.stdio[4].setEncoding("utf8");
browser.stdio[4].on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\0")) >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    pending.get(message.id)?.(message);
  }
});
function send(method, params = {}, sessionId) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}`));
    }, 30_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(method + ": " + message.error.message));
      else resolve(message.result);
    });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

async function until(reason, read, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await wait(100);
  }
  throw new Error("Timed out waiting for " + reason);
}

async function open(url) {
  const { targetId } = await send("Target.createTarget", { url });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  async function evaluate(expression) {
    const reply = await send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (reply.exceptionDetails)
      throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }
  await until(url, () =>
    evaluate("location.href === " + JSON.stringify(url) + ' && document.readyState === "complete"')
  );
  return { targetId, evaluate };
}

async function unpack() {
  const { version } = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const zip = await JSZip.loadAsync(
    await readFile(join(distDir, `webblackbox-${version}-chrome.zip`))
  );
  for (const file of Object.values(zip.files)) {
    if (file.dir) continue;
    const path = join(extension, file.name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await file.async("nodebuffer"));
  }
  const manifest = JSON.parse(await readFile(join(extension, "manifest.json"), "utf8"));
  assert(manifest.permissions.includes("activeTab"));
  assert(
    !manifest.permissions.includes("webRequest") && !manifest.permissions.includes("debugger")
  );
  assert(!manifest.host_permissions && !manifest.content_scripts);
}

async function exercise(id, url, { reloadPage = false, mode = "lite", idle = false } = {}) {
  const controlsUrl = `chrome-extension://${id}/sessions.html`;
  let controls = await open(controlsUrl);
  const page = await open(url);
  const message = (data) =>
    controls.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(data)})`);
  const sessions = async () => (await message({ kind: "ui.request-session-list" })).sessions;
  const { targetId } = await until("test tab", async () => {
    const { targetInfos } = await send("Target.getTargets", { filter: [{ type: "tab" }] });
    return targetInfos.find((target) => target.url === url);
  });
  await send("Target.activateTarget", { targetId: page.targetId });
  if (mode === "full") {
    const tabId = await controls.evaluate(
      "chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => tab.id)"
    );
    const denied = await message({ kind: "ui.start", mode, tabId });
    assert.equal(denied.ok, false, "A tab without activeTab access must fail to start");
    assert(!(await sessions()).some((row) => row.tabId === tabId));
  }
  await send("Extensions.triggerAction", { id, targetId });
  const tabId = await until("activeTab access", () =>
    controls.evaluate(
      `chrome.tabs.query({}).then(tabs=>tabs.find(t=>t.url===${JSON.stringify(url)})?.id)`
    )
  );
  const start = await message({
    kind: "ui.start",
    mode,
    tabId,
    reloadPage,
    visualCapture: "screenshots"
  });
  assert.equal(start.ok, true, start.error);
  await until("recording after start", () =>
    page
      .evaluate(
        `document.querySelector('[data-webblackbox-indicator]') !== null && window.__WEBBLACKBOX_INJECTED__ === true &&
    (!${reloadPage} || performance.getEntriesByType("navigation")[0].type === "reload")`
      )
      .catch(() => false)
  );
  const navigations = reloadPage ? 3 : 0;
  for (let i = 1; i <= navigations; i++) {
    await page.evaluate(
      `document.querySelector("a").href = "/next/${i}"; document.querySelector("a span").click()`
    );
    await until("capture after link " + i, () =>
      page
        .evaluate(
          `location.pathname === "/next/${i}" && document.readyState === "complete" &&
      document.querySelector('[data-webblackbox-indicator]') !== null && window.__WEBBLACKBOX_INJECTED__ === true`
        )
        .catch(() => false)
    );
  }
  // Stop in the same turn in which both responses have reached page code.
  await page.evaluate(`new Promise(resolve => {
    const ready = () => {
      if (document.body.dataset.fetch === "503" && document.body.dataset.xhr === "503") {
        observer.disconnect();
        resolve(true);
      }
    };
    const observer = new MutationObserver(ready);
    observer.observe(document.body, { attributes: true });
    document.querySelector('button').click();
  })`);
  const stop = await message({ kind: "ui.stop", tabId });
  assert.equal(stop.ok, true, stop.error);
  const session = (await sessions()).find((row) => row.tabId === tabId);
  assert(session && !session.active && session.eventCount > 0);
  if (idle) {
    await send("Target.closeTarget", { targetId: controls.targetId });
    await send("Target.activateTarget", { targetId: page.targetId });
    // Exceed the requested export window and verify the real idle transition.
    await wait(61_000);
    await until(
      "idle worker with a surviving offscreen document",
      async () => {
        const { targetInfos } = await send("Target.getTargets", { filter: [{}] });
        const targets = targetInfos.filter((t) => t.url.startsWith(`chrome-extension://${id}/`));
        return (
          targets.some((t) => t.url.endsWith("/offscreen.html")) &&
          !targets.some((t) => t.type === "service_worker")
        );
      },
      45_000
    );
    controls = await open(controlsUrl);
    const restored = (await sessions()).find((row) => row.sid === session.sid);
    assert.equal(restored?.eventCount, session.eventCount);
  }
  const passphrase = "store-smoke";
  const result = await message({
    kind: "ui.export",
    sid: session.sid,
    passphrase,
    saveAs: false,
    policy: { recentWindowMs: 60_000 }
  });
  assert.equal(result.ok, true, result.error);
  const file = (await readdir(downloads, { recursive: true })).find(
    (path) => path.endsWith(".webblackbox") || path.endsWith(".zip")
  );
  assert(file, "No downloaded archive");
  const path = join(downloads, file);
  const player = await WebBlackboxPlayer.open(await readFile(path), { passphrase });
  const events = player.query();
  assert.equal(events.length, session.eventCount, "Incomplete stopped session");
  assert.equal(events.filter((e) => e.type === "user.click").length, 1 + navigations);
  assert.equal(events.filter((e) => e.type === "error.exception").length, 1);
  assert(events.some((e) => e.type === "console.entry"));
  const config = events.find((e) => e.type === "meta.config").data;
  assert.equal(config.mode, mode);
  assert.equal(config.capturePolicy.categories.cdp, "off");
  assert.equal(config.capturePolicy.categories.network, "metadata");
  assert.equal(config.sampling.bodyCaptureMaxBytes, 0);
  const shots = events.filter((e) => e.type === "screen.screenshot");
  if (mode === "full") {
    assert(shots.length > 0, "Missing Full screenshot");
    for (const shot of shots) {
      assert(!shot.data.dataUrl);
      const image = await player.getBlob(shot.data.shotId);
      assert(image?.mime.startsWith("image/") && image.bytes.length > 0);
    }
  } else assert.equal(shots.length, 0);
  assert(!events.some((e) => e.type === "network.body"));
  assert.doesNotMatch(
    JSON.stringify(events),
    /private-(?:query|header|body|response|exception)-marker/
  );
  for (const [method, route] of [
    ["POST", "/api/save"],
    ["GET", "/api/check"]
  ]) {
    const requests = player.getNetworkWaterfall().filter((r) => r.url?.endsWith(route));
    assert.equal(requests.length, 1, JSON.stringify(requests));
    assert.equal(requests[0].method, method);
    assert.equal(requests[0].status, 503);
  }
  assert(!(await sessions()).some((row) => row.sid === session.sid));
  console.log("Store archive verified", {
    mode,
    reloadPage,
    navigations,
    idle,
    events: events.length,
    screenshots: shots.length
  });
  await rm(path);
  for (const target of [page, controls])
    await send("Target.closeTarget", { targetId: target.targetId });
}

try {
  await unpack();
  await mkdir(downloads);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log((await send("Browser.getVersion")).product);
  await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  const { id } = await send("Extensions.loadUnpacked", { path: extension });
  await exercise(id, url);
  await exercise(id, url, { reloadPage: true });
  await exercise(id, url, { mode: "full", idle: true });
} finally {
  server.closeAllConnections();
  server.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    const exit = once(browser, "exit");
    const timer = setTimeout(() => browser.kill("SIGKILL"), 5000);
    await send("Browser.close").catch(() => browser.kill());
    await exit;
    clearTimeout(timer);
  }
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
