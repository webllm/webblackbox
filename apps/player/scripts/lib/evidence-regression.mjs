import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { WebBlackboxPlayer } from "@webblackbox/player-sdk";
import { FlightRecorderPipeline, MemoryPipelineStorage } from "@webblackbox/pipeline";
import { DEFAULT_CAPTURE_POLICY } from "@webblackbox/protocol";

const passphrase = "synthetic-playback-test";

export async function prepareEvidenceFixtures(dir) {
  await build({
    config: false,
    entry: { lite: fileURLToPath(import.meta.resolve("webblackbox/lite-sdk")) },
    format: ["esm"],
    platform: "browser",
    splitting: false,
    noExternal: [/.*/],
    outDir: dir,
    outExtension: () => ({ js: ".js" }),
    silent: true
  });
  await writeFile(
    resolve(dir, "draft.html"),
    `<!doctype html><label>Draft <input></label><button>Save</button><output></output>
    <script type="module">import {WebBlackboxLiteSdk} from "./lite.js";
    window.sdk=new WebBlackboxLiteSdk(); await sdk.start();
    window.addEventListener("message",({source,data})=>{
      if(source===window && data?.source==="webblackbox-injected" &&
        (data.events ?? [data]).some(e=>e.rawType==="fetch" && e.payload?.status===503)) window.responseCaptured=true;
    });
    document.querySelector("button").onclick=async()=>{
      const result=await fetch("/api/save",{method:"POST",body:document.querySelector("input").value});
      document.querySelector("output").textContent=String(result.status);
    }; window.ready=true;</script>`
  );
  for (const [scan, title] of [
    ["blocked", "audit@example.test"],
    ["passed", "Sample"]
  ]) {
    await writeSyntheticArchive(dir, "scan-" + scan, [{ id: "click", type: "user.click" }], {
      scan,
      title
    });
  }
  await writeSyntheticArchive(dir, "metadata", [{ id: "meta", type: "meta.config" }]);
  await writeSyntheticArchive(dir, "redirect", [
    { id: "click", type: "user.click", ref: { act: "A" } },
    {
      id: "start",
      type: "network.request",
      ref: { req: "R", act: "A" },
      data: { request: { method: "POST", url: "/old" } }
    },
    {
      id: "target",
      type: "network.request",
      ref: { req: "R" },
      data: {
        redirectResponse: { url: "/old", status: 303 },
        request: { method: "GET", url: "/save" }
      }
    },
    {
      id: "final",
      type: "network.response",
      ref: { req: "R" },
      data: { response: { url: "/save", status: 503 } }
    }
  ]);
  await writeSyntheticArchive(dir, "retry", [
    { id: "click", type: "user.click", ref: { act: "save" } },
    {
      id: "r1",
      type: "network.request",
      ref: { act: "save", req: "first" },
      data: { method: "POST", url: "/save" }
    },
    { id: "auth", type: "network.response", ref: { req: "first" }, data: { status: 401 } },
    {
      id: "r2",
      type: "network.request",
      ref: { act: "save", req: "retry" },
      data: { method: "POST", url: "/save" }
    },
    { id: "success", type: "network.response", ref: { req: "retry" }, data: { status: 200 } },
    {
      id: "exception",
      type: "error.unhandledrejection",
      ref: { act: "save" },
      data: { message: "example" }
    },
    { id: "end", type: "meta.session.end" }
  ]);
  const requests = Array.from({ length: 361 }, (_, i) => ({
    id: "request-" + i,
    type: "network.request",
    ref: { req: "R" + i, act: "A" },
    data: { method: "GET", url: "/route/" + i }
  }));
  await writeSyntheticArchive(dir, "many-requests", [
    { id: "trigger", type: "user.click", ref: { act: "A" } },
    ...requests,
    {
      id: "transport",
      type: "network.failed",
      ref: { req: "R360" },
      data: { errorText: "unavailable" }
    },
    { id: "end", type: "meta.session.end" }
  ]);
}

async function writeSyntheticArchive(dir, name, rows, { scan, title } = {}) {
  const sid = "S-" + name,
    startedAt = Date.UTC(2026, 0, 1);
  const pipeline = new FlightRecorderPipeline({
    storage: new MemoryPipelineStorage(),
    session: {
      sid,
      tabId: 0,
      startedAt,
      endedAt: startedAt + rows.length,
      mode: "lite",
      url: "https://example.test",
      title,
      tags: []
    },
    capturePolicy: DEFAULT_CAPTURE_POLICY
  });
  await pipeline.start();
  for (const [mono, row] of rows.entries()) {
    await pipeline.ingest({
      v: 1,
      sid,
      tab: 0,
      t: startedAt + mono,
      mono,
      data: {},
      privacy: {
        category: row.type.startsWith("network.") ? "network" : "system",
        sensitivity: "low",
        redacted: true
      },
      ...row
    });
  }
  const { bytes, privacyManifest } = await pipeline.exportBundle({
    passphrase: scan ? passphrase : undefined,
    allowPlaintextLocalExport: !scan,
    recentWindowMs: null
  });
  if (scan) assert.equal(privacyManifest.scanner.status, scan);
  await writeFile(resolve(dir, name + ".webblackbox"), bytes);
}

export async function verifyEvidenceWorkflows({
  client,
  playerUrl,
  artifactsDir: dir,
  waitFor,
  loadArchiveFile
}) {
  const page = new URL("webblackbox/", playerUrl).href;
  const until = (expression, why) =>
    waitFor(async () => (await client.evaluate(`Boolean(${expression})`)) || null, 15_000, 70, why);
  const click = (selector) =>
    client.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  async function visit(url, ready) {
    await client.send("Page.navigate", { url });
    await until(
      `location.href === ${JSON.stringify(url)} && (${ready})`,
      "Page did not become ready: " + url
    );
  }
  const detail = () =>
    client.evaluate('JSON.parse(document.getElementById("event-details").textContent)');
  const chainIds = () =>
    client.evaluate(
      'Array.from(document.querySelectorAll("[data-evidence-event]"),b=>b.dataset.evidenceEvent)'
    );
  const counts = () =>
    client.evaluate(
      'Object.fromEntries(Array.from(document.querySelectorAll("[data-evidence-count]"),b=>[b.dataset.evidenceCount,Number(b.textContent)]))'
    );
  const at = (id) =>
    until(
      `document.querySelector('[data-evidence-event][aria-pressed="true"]')?.dataset.evidenceEvent === ${JSON.stringify(id)}`,
      "Evidence not selected: " + id
    );
  const feedback = (text) =>
    until(
      `document.getElementById("feedback")?.textContent.includes(${JSON.stringify(text)})`,
      "Missing feedback: " + text
    );
  const selectFile = (name) => loadArchiveFile(client, resolve(dir, name + ".webblackbox"));
  async function exportLite() {
    const base64 = await client.evaluate(
      `(async()=>{await sdk.flush();const {bytes}=await sdk.export({passphrase:${JSON.stringify(passphrase)},stopCapture:true});return btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""))})()`
    );
    return Buffer.from(base64, "base64");
  }

  let savePosts = 0;
  const uploads = [];
  await client.send("Network.enable");
  client.on("Network.requestWillBeSent", ({ request }) => {
    if (request.method === "POST" && new URL(request.url).pathname === "/api/save") savePosts++;
    if (new URL(request.url).pathname === "/api/share/upload") uploads.push(request.method);
  });
  await visit(new URL("fixtures/draft.html", playerUrl).href, "window.ready === true");
  await client.evaluate('document.querySelector("input").focus()');
  await client.send("Input.insertText", { text: "test draft" });
  const pos = await client.evaluate(
    '(()=>{const r=document.querySelector("button").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()'
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await client.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...pos });
  await until(
    'document.querySelector("output").textContent==="503" && window.responseCaptured',
    "Save did not receive HTTP 503"
  );
  const bytes = await exportLite();
  await writeFile(resolve(dir, "real-lite.webblackbox"), bytes);
  await writeFile(resolve(dir, "compare-lite.webblackbox"), bytes);
  const reader = await WebBlackboxPlayer.open(bytes, { passphrase });
  const [request] = reader.getNetworkWaterfall();
  assert.ok(request, "Missing real Lite save request");
  assert.equal(request.status, 503);
  assert.equal(request.failed, false);
  assert.match(reader.generateBugReport(), /POST .*\/api\/save -> 503/);
  const response = reader.events.find(
    (e) => e.type === "network.response" && e.ref?.req === request.reqId
  );
  const start = reader.events.find(
    (e) => e.type === "network.request" && e.ref?.req === request.reqId
  );
  const trigger = reader.events.find(
    (e) => e.type === "user.click" && e.ref?.act === start.ref.act
  );
  assert.ok(response && start && trigger);
  assert.equal(trigger.data.target.text, undefined);

  await visit(new URL("fixtures/draft.html?immediate", playerUrl).href, "window.ready === true");
  const stopped = await client.evaluate(`(async()=>{
    const field = document.querySelector("input");
    field.click();
    await fetch("/api/xhr/good");
    console.error("synthetic final message");
    window.dispatchEvent(new ErrorEvent("error", { message: "synthetic final error", lineno: 1 }));
    const exporting = sdk.export({passphrase:${JSON.stringify(passphrase)}});
    field.click();
    const {bytes} = await exporting;
    return btoa(Array.from(bytes,b=>String.fromCharCode(b)).join(""));
  })()`);
  const finalReader = await WebBlackboxPlayer.open(Buffer.from(stopped, "base64"), { passphrase });
  for (const type of ["user.click", "network.response", "console.entry", "error.exception"]) {
    assert.equal(
      finalReader.events.filter((e) => e.type === type).length,
      1,
      "Immediate stop lost or duplicated " + type
    );
  }

  await visit(new URL("fixtures/draft.html?xhr", playerUrl).href, "window.ready === true");
  const outcomes = await client.evaluate(`(async () => {
    const xhr = new XMLHttpRequest();
    let complete;
    xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = (event) => complete(event.type);
    window.addEventListener("message", ({source, data}) => {
      if (source === window && data?.source === "webblackbox-injected" &&
        (data.events ?? [data]).some(e => e.rawType === "xhr" && e.payload.phase === "end" && e.payload.url.endsWith("/again")))
        window.xhrCaptured = true;
    });
    const outcomes = [];
    for (const path of ["good", "disconnect", "abort", "timeout", "again"]) {
      const finished = new Promise(resolve => { complete = resolve; });
      xhr.open("GET", "/api/xhr/" + path);
      xhr.timeout = path === "timeout" ? 50 : 0;
      xhr.send();
      if (path === "abort") xhr.abort();
      outcomes.push(await finished);
    }
    return outcomes;
  })()`);
  assert.deepEqual(outcomes, ["load", "error", "abort", "timeout", "load"]);
  await until("window.xhrCaptured", "Final XHR did not reach the Lite recorder");
  const xhrReader = await WebBlackboxPlayer.open(await exportLite(), { passphrase });
  const rows = xhrReader.getNetworkWaterfall();
  assert.equal(new Set(rows.map((r) => r.reqId)).size, 5);
  assert.deepEqual(
    rows.map((r) => [r.url, r.status, r.failed]),
    [
      ["/api/xhr/good", 200, false],
      ["/api/xhr/disconnect", 0, true],
      ["/api/xhr/abort", 0, true],
      ["/api/xhr/timeout", 0, true],
      ["/api/xhr/again", 200, false]
    ]
  );
  const failedEvents = xhrReader.events.filter((e) => e.type === "network.failed");
  assert.equal(failedEvents.length, 3);
  for (const row of rows.filter((r) => r.failed)) {
    const failure = failedEvents.find((e) => e.ref?.req === row.reqId);
    assert.equal(failure?.data.url, row.url);
    assert.equal(failure.data.canceled === true, row.url.endsWith("/abort"));
  }
  assert.ok(rows[1].endMono <= rows[2].startMono, "The disconnect happened before the next open");

  await visit(page + "?lang=zh-CN", 'document.getElementById("open-save-example")');
  await selectFile("real-lite");
  await until(
    'document.getElementById("archive-passphrase-dialog").open',
    "Encrypted archive did not prompt"
  );
  await client.evaluate(
    `document.getElementById("archive-passphrase-input").value=${JSON.stringify(passphrase)};document.getElementById("archive-passphrase-confirm").click()`
  );
  await at(response.id);
  assert.deepEqual(await counts(), { affected: 1, http: 1, transport: 0, js: 0 });
  assert.deepEqual(await chainIds(), [trigger.id, start.id, response.id]);
  assert.match(
    await client.evaluate('document.querySelector(".evidence-media").textContent'),
    /已关闭截图和录像/
  );
  for (const ev of [trigger, start, response]) {
    await click(`[data-evidence-event="${ev.id}"]`);
    const selected = await detail();
    assert.deepEqual(selected.event, ev);
    assert.equal(
      await client.evaluate('Number(document.getElementById("playback-progress").value)'),
      Math.round(selected.playbackOffsetMs)
    );
  }
  await client.evaluate('document.querySelector("[data-evidence-event]").focus()');
  for (const type of ["rawKeyDown", "keyUp"])
    await client.send("Input.dispatchKeyEvent", {
      type,
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32
    });
  await at(trigger.id);
  assert.equal(
    await client.evaluate('document.getElementById("playback-toggle").textContent.trim()'),
    "播放"
  );

  // A newer file wins even if an older sample read finishes afterward.
  await client.evaluate(`window.originalFetch = window.fetch;
    window.fetch = async (...args)=>{const result=await originalFetch(...args);window.held=new Promise(r=>window.finishRead=r);await held;return result;};
    document.getElementById("open-save-example").click()`);
  await until('typeof window.finishRead==="function"', "Sample read did not start");
  await selectFile("many-requests");
  await at("transport");
  await client.evaluate("window.fetch=window.originalFetch;window.finishRead()");
  await feedback("many-requests");
  assert.deepEqual(await counts(), { affected: 1, http: 0, transport: 1, js: 0 });
  assert.equal(
    await client.evaluate('document.querySelector("#waterfall-body tr.selected")?.dataset.reqId'),
    "R360"
  );
  await client.evaluate(`for (const id of ["text-filter","network-filter"]) {
    const el=document.getElementById(id);el.value="no match";el.dispatchEvent(new Event("input",{bubbles:true}));
  }`);
  assert.equal((await detail()).event.id, "transport");
  assert.equal(
    await client.evaluate('document.querySelector("#waterfall-body tr.selected")?.dataset.reqId'),
    "R360"
  );
  await click(".evidence-links button");
  assert.equal(await client.evaluate("document.activeElement.dataset.eventId"), "transport");
  assert.equal(
    await client.evaluate('document.getElementById("network-filter").value'),
    "no match"
  );

  await loadArchiveFile(client, resolve(dir, "mixed-mono-playback.webblackbox"), "#compare-input");
  await feedback("mixed-mono-playback");
  assert.equal((await detail()).event.id, "transport");
  await selectFile("real-lite");
  await until(
    'document.getElementById("archive-passphrase-dialog").open',
    "Missing cancelable password prompt"
  );
  await client.evaluate('document.getElementById("archive-passphrase-dialog").close("cancel")');
  await feedback("已取消");
  assert.equal((await detail()).event.id, "transport");
  // Concurrent slots share the password dialog. Canceling a superseded primary must not cancel the comparison.
  await selectFile("real-lite");
  await until(
    'document.getElementById("archive-passphrase-dialog").open',
    "Missing primary dialog"
  );
  await loadArchiveFile(client, resolve(dir, "compare-lite.webblackbox"), "#compare-input");
  await click("#open-save-example");
  await until(
    'document.getElementById("archive-passphrase-dialog").open && document.getElementById("archive-passphrase-context").textContent.includes("compare-lite")',
    "Comparison did not receive its own prompt"
  );
  await at("E-00000005");
  await client.evaluate(
    `document.getElementById("archive-passphrase-input").value=${JSON.stringify(passphrase)};document.getElementById("archive-passphrase-confirm").click()`
  );
  await feedback("compare-lite");
  assert.equal((await detail()).event.id, "E-00000005");
  await selectFile("retry");
  await at("exception");
  assert.deepEqual(await counts(), { affected: 1, http: 1, transport: 0, js: 1 });
  await client.evaluate(
    `const menu=document.querySelector(".evidence-heading select");menu.value="auth";menu.dispatchEvent(new Event("change",{bubbles:true}));`
  );
  await at("auth");
  assert.deepEqual(await chainIds(), ["click", "r1", "auth"]);
  assert.equal((await detail()).event.data.status, 401);
  await selectFile("redirect");
  await at("final");
  assert.deepEqual(await chainIds(), ["click", "start", "target", "final"]);
  assert.match(
    await client.evaluate('document.getElementById("evidence-title").textContent'),
    /GET \/save.*503/
  );
  await click('[data-evidence-event="target"]');
  assert.equal((await detail()).event.data.redirectResponse.status, 303);
  await selectFile("metadata");
  await until(
    'document.getElementById("evidence-title")?.textContent.includes("元数据")',
    "Metadata-only state missing"
  );

  await selectFile("later-image");
  await at("E-090");
  await until(
    'document.querySelector(".evidence-media button")',
    "No link to the later screenshot"
  );
  await click(".evidence-media button");
  assert.equal(
    await client.evaluate('Number(document.getElementById("playback-progress").value)'),
    1000
  );
  await click('[data-evidence-event="E-090"]');
  assert.equal(
    await client.evaluate('Number(document.getElementById("playback-progress").value)'),
    350
  );
  await selectFile("broken-image");
  await until(
    'document.querySelector(".evidence-media")?.textContent.includes("解码")',
    "Image decode error not shown"
  );
  await at("E-090");

  for (const [lang, width] of [
    ["zh-CN", 375],
    ["en", 320]
  ]) {
    await client.send("Emulation.setDeviceMetricsOverride", {
      width,
      height: 667,
      deviceScaleFactor: 1,
      mobile: false
    });
    await visit(page + "?lang=" + lang, 'document.querySelector("#open-save-example")');
    await click("#open-save-example");
    await at("E-00000005");
    assert.deepEqual(await counts(), { affected: 1, http: 1, transport: 0, js: 0 });
    assert.deepEqual(await chainIds(), ["E-00000003", "E-00000004", "E-00000005"]);
    const overview =
      await client.evaluate(`(()=>{const el=document.querySelector("[data-evidence-event]");const rect=el.getBoundingClientRect();
      return {title:document.getElementById("evidence-title").textContent,visible:rect.width>0 && rect.top>=0 && rect.bottom<=innerHeight,
      overflow:document.getElementById("evidence-stage").scrollWidth>innerWidth,
      sample:performance.getEntriesByType("resource").filter(r=>r.name.endsWith("/webblackbox/examples/save-503.webblackbox")).length};})()`);
    assert.match(overview.title, /POST \/api\/save.*503/);
    assert.equal(overview.visible, true);
    assert.equal(overview.overflow, false, JSON.stringify({ lang, width, overview }));
    assert.equal(overview.sample, 1);
    assert.equal(await client.evaluate("window.scrollY"), 0);

    const firstNode = '[data-evidence-event="E-00000003"]';
    await click(firstNode);
    await at("E-00000003");
    assert.equal((await detail()).event.type, "user.click");
    const isVisible = (selector) =>
      client.evaluate(`(()=>{const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return rect.height > 0 && rect.top >= 0 && rect.top < innerHeight;})()`);
    assert.equal(await isVisible("#event-details"), true, lang + " raw event outside the viewport");
    assert.equal(await client.evaluate("document.activeElement.id"), "return-to-evidence");
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await client.send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" });
    await client.send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
    await until(
      'document.activeElement.dataset.evidenceEvent === "E-00000003"',
      lang + " keyboard return did not focus the selected node"
    );
    assert.equal(
      await isVisible(firstNode),
      true,
      lang + " returned evidence outside the viewport"
    );
  }
  await client.evaluate(`(async()=>{
    const data=new DataTransfer();
    const bytes=await (await fetch("/fixtures/many-requests.webblackbox")).arrayBuffer();
    data.items.add(new File([bytes],"dropped.webblackbox"));
    window.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:data}));
  })()`);
  await at("transport");
  const shared = new URL("share/demo5031", playerUrl).href;
  await visit(
    page + "?share=" + encodeURIComponent(shared),
    'document.querySelector("#archive-input")'
  );
  await at("E-00000005");
  const bad = new URL("share/badshare1", playerUrl).href;
  await visit(
    page + "?lang=en&share=" + encodeURIComponent(bad),
    'document.querySelector("#archive-input")'
  );
  await until(
    'document.getElementById("feedback").textContent.toLowerCase().includes("fail")',
    "Invalid share reported success"
  );
  assert.equal(await client.evaluate('document.getElementById("evidence-stage").hidden'), true);
  // A private title is absent from the event preview, but it can still block
  // the archive scan. Exercise the upload guard even if the UI is bypassed.
  for (const scan of ["blocked", "passed"]) {
    await visit(page + "?lang=en&scan=" + scan, 'document.getElementById("archive-input")');
    await selectFile("scan-" + scan);
    await until(
      'document.querySelector("#archive-passphrase-dialog").open',
      "Missing password prompt"
    );
    await client.evaluate(
      `document.querySelector("#archive-passphrase-input").value=${JSON.stringify(passphrase)};document.querySelector("#archive-passphrase-confirm").click()`
    );
    await until('document.querySelector("#share-upload:enabled")', "Archive not ready");
    await click("#share-upload");
    await until('document.querySelector("#share-upload-dialog").open', "Missing privacy preflight");
    const status = await client.evaluate(`(() => {
      document.querySelector("#share-upload-base-url").value = location.origin;
      const check = document.querySelector("#share-upload-privacy-reviewed");
      check.checked = true;
      check.dispatchEvent(new Event("change", { bubbles: true }));
      return { locked: check.disabled, confirmDisabled: document.querySelector("#share-upload-confirm").disabled,
        scanner: document.querySelector("#share-privacy-scanner")?.dataset.status };
    })()`);
    if (scan === "blocked") {
      await client.evaluate('document.querySelector("#share-upload-dialog").close("confirm")');
      await client.evaluate("new Promise(resolve => setTimeout(resolve, 300))");
      assert.deepEqual(uploads, [], "Blocked archive initiated a request");
    } else {
      await click("#share-upload-confirm");
      await waitFor(() => uploads.length || null, 5_000, 50, "Approved archive was not uploaded");
      assert.deepEqual(uploads, ["POST"]);
    }
    assert.deepEqual(status, {
      locked: scan === "blocked",
      confirmDisabled: scan === "blocked",
      scanner: scan
    });
  }
  assert.equal(savePosts, 1, "Inspecting evidence must not replay the save");
  console.log(
    "Evidence workflows passed: encrypted Lite capture, raw events, filtered request 361, media failures, bilingual sample and share import."
  );
}
