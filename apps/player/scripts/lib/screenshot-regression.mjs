import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { WebBlackboxPlayer } from "@webblackbox/player-sdk";
import { DEFAULT_CAPTURE_POLICY } from "@webblackbox/protocol";

// Verify the pixels in the encrypted archive, independently of the renderer
// options, event redaction flags, and the archive's text scanner.
export async function verifyScreenshotMask({ client, playerUrl, artifactsDir, waitFor }) {
  await writeFile(
    resolve(artifactsDir, "mask.html"),
    `<!doctype html>
    <style>
      html,body { background:white; margin:0 }
      div,input { display:block; width:150px; height:28px; background:red; color:white }
      #public { background:blue }
    </style>
    <div id="public">Public</div><div data-sensitive>Private</div>
    <div data-webblackbox-redact>Private</div><input value="Private">
    <div class="custom">Private</div>
    <script type="module">
      import {WebBlackboxLiteSdk} from "./lite.js";
      window.capture = async (policy) => {
        let ready;
        const captured = new Promise(resolve => { ready = resolve });
        const sdk = new WebBlackboxLiteSdk({
          showIndicator: false, injectHooks: false, sampling: { screenshotIdleMs: 60000 },
          config: { capturePolicy: policy, redaction: { blockedSelectors: [".custom"] } },
          recorderHooks: { onEvent(e) { if (e.type === "screen.screenshot") ready() } }
        });
        await sdk.start();
        sdk.emitMarker("frame");
        if (policy.categories.screenshots !== "off") await Promise.race([
          captured, new Promise((_, reject) => setTimeout(() => reject(Error("Missing image")), 10000))
        ]);
        const {bytes} = await sdk.export({passphrase:"image-test", includeScreenshots:true});
        await sdk.dispose();
        return btoa(Array.from(bytes,b => String.fromCharCode(b)).join(""));
      };
    </script>`
  );
  await client.send("Page.navigate", { url: new URL("fixtures/mask.html", playerUrl).href });
  await waitFor(
    () => client.evaluate("typeof window.capture === 'function' || null"),
    10_000,
    50,
    "Screenshot fixture did not load"
  );
  for (const screenshots of ["allow", "masked", "off"]) {
    const policy = {
      ...DEFAULT_CAPTURE_POLICY,
      categories: { ...DEFAULT_CAPTURE_POLICY.categories, screenshots }
    };
    const base64 = await client.evaluate(`window.capture(${JSON.stringify(policy)})`);
    const player = await WebBlackboxPlayer.open(Buffer.from(base64, "base64"), {
      passphrase: "image-test"
    });
    const shots = player.query().filter((e) => e.type === "screen.screenshot");
    if (screenshots === "off") {
      assert.equal(shots.length, 0);
    } else {
      assert(shots.length > 0, `Missing screenshot for ${screenshots}`);
    }
    for (const shot of shots) {
      const image = await player.getBlob(shot.data.shotId);
      assert(image);
      const encoded = Buffer.from(image.bytes).toString("base64");
      const [red, blue] = await client.evaluate(`(async()=>{
        const bytes=Uint8Array.from(atob("${encoded}"), c=>c.charCodeAt(0));
        const bitmap=await createImageBitmap(new Blob([bytes]));
        const canvas=document.createElement("canvas");
        canvas.width=bitmap.width; canvas.height=bitmap.height;
        const ctx=canvas.getContext("2d");
        ctx.drawImage(bitmap,0,0);
        bitmap.close();
        const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
        let red=0,blue=0;
        for(let i=0;i<pixels.length;i+=4){
          const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
          if(r>180 && g<70 && b<70) red++;
          if(r<70 && g<70 && b>180) blue++;
        }
        return [red,blue];
      })()`);
      assert(blue > 100, "Public region disappeared");
      if (screenshots === "allow") assert(red > 100, "Missing unmasked control");
      else assert.equal(red, 0, "Masked image contains private pixels");
    }
  }
  console.log("Encrypted screenshot pixel checks passed.");
}
