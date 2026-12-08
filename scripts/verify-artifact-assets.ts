import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server/index.ts";
import { withFixturePublisher } from "../tests/fixtures/document-publisher.ts";
import { browserPasskeyLogin, browserSession } from "./browser.ts";
import { fixtureLoginLink } from "./fixture-auth.ts";

const executable = process.env.ALLGATHER_TEST_BROWSER;
if (!executable) throw new Error("Set ALLGATHER_TEST_BROWSER");
const root = mkdtempSync(join(tmpdir(), "allgather-assets-browser-"));
const downloads = join(root, "downloads");
mkdirSync(downloads);
const running = await startServer({
  dataDir: join(root, "state"),
  port: 0,
  ownerUrl: "http://localhost:0",
  gitSyncSeconds: 0,
});
const owner = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] } as const;
const dispatch = <T>(name: string, input: Record<string, unknown>) =>
  withFixturePublisher(
    running.workspace,
    name as never,
    { operation_key: crypto.randomUUID(), ...input },
    owner,
  ) as Promise<T>;
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4YOT2HwAF5gJoREHQgAAAAABJRU5ErkJggg==",
  "base64",
);
const file = (path: string, mediaType: string, body: string | Buffer) => ({
  path,
  mediaType,
  base64: Buffer.from(body).toString("base64"),
});
const page = `<!doctype html><html><body>
<img id="static" src="assets/pic.png" alt="Static">
<img id="set" srcset="assets/pic.png 1x" alt="Set">
<div style="height:4000px"></div>
<img id="lazy" loading="lazy" src="assets/pic.png" alt="Lazy">
<div id="gallery"></div>
<video id="clip" src="media/clip.webm" preload="auto" muted></video>
<audio id="sound" preload="none"><source src="media/sound.ogg" type="audio/ogg"></audio>
<script type="module">
import r3 from "/r3/utility.js";
window.r3 = r3;
window.json = await (await r3.readAsset("data/model.json")).text();
window.missing = await r3.readAsset("data/missing.bin").then(() => "", (error) => error.message);
window.fetched = await (await fetch("data/model.json")).text();
const ranged = await fetch("data/model.json", { headers: { range: "bytes=1-4" } });
window.ranged = [ranged.status, await ranged.text()];
window.fetchMissing = (await fetch("data/missing.bin")).status;
const bound = document.createElement("video");
bound.id = "boundClip";
bound.preload = "auto";
window.releaseMedia = r3.bindMedia(bound, "media/clip.webm");
document.body.append(bound);
const image = new Image(1, 1);
image.id = "bound";
image.alt = "Bound";
image.loading = "eager";
window.release = r3.bindImage(image, "assets/pic.png");
document.querySelector("#gallery").append(image);
localStorage.setItem("visits", String(Number(localStorage.getItem("visits") ?? 0) + 1));
window.visits = localStorage.getItem("visits");
window.worker = await new Promise((resolve) => {
  const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(1+1)"], { type: "text/javascript" })));
  worker.onmessage = (event) => resolve(event.data);
  worker.onerror = () => resolve("blocked");
});
window.fileWorker = await new Promise((resolve) => {
  const worker = new Worker("worker.js");
  worker.onmessage = (event) => resolve(event.data);
  worker.onerror = () => resolve("blocked");
});
window.outside = await fetch("https://example.invalid/").then(() => "reached", () => "blocked");
window.assetsReady = true;
</script></body></html>`;
let browser: Awaited<ReturnType<typeof browserSession>> | undefined;
try {
  const html = await dispatch<{ id: string }>("docs_create", {
    kind: "html",
    title: "Assets",
  });
  for (const expected_seq of [0, 1])
    await dispatch("docs_publish", {
      artifact_id: html.id,
      expected_seq,
      content: {
        kind: "html",
        files: [
          file("index.html", "text/html", page),
          file("assets/pic.png", "image/png", pixel),
          file("data/model.json", "application/json", '{"ok":true}'),
          file(
            "worker.js",
            "text/javascript",
            "fetch('data/model.json').then(r=>r.text()).then(postMessage)",
          ),
          file("media/clip.webm", "video/webm", Buffer.from("clip bytes")),
          file("media/sound.ogg", "audio/ogg", Buffer.from("sound bytes")),
        ],
      },
    });
  const files = await dispatch<{ id: string }>("docs_create", { kind: "files", title: "Bin" });
  const binary = Buffer.from([0, 1, 2, 3, 254, 255]);
  await dispatch("docs_publish", {
    artifact_id: files.id,
    expected_seq: 0,
    content: {
      kind: "files",
      files: [
        file("notes.md", "text/markdown", "# Notes"),
        file("data.bin", "application/octet-stream", binary),
      ],
    },
  });

  browser = await browserSession(executable, ["--disable-site-isolation-trials"]);
  const b = browser;
  await b.command("Page.navigate", { url: running.settings.ownerUrl });
  await browserPasskeyLogin(b, await fixtureLoginLink(join(root, "state")));
  const frameContext = async (expression: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      for (const context of b.contexts.values()) {
        if (!context.auxData?.isDefault) continue;
        try {
          if (await b.evaluate(expression, context.id)) return context.id;
        } catch {}
      }
      await Bun.sleep(100);
    }
    throw new Error(`Preview document did not satisfy ${expression}`);
  };
  const open = async (id: string, query = "") => {
    await b.command("Page.navigate", {
      url: `${running.settings.ownerUrl}/doc/${id}${query}`,
    });
    await b.until(`!!document.querySelector('[data-artifact-title]')`);
    await Bun.sleep(300);
    await b.evaluate(
      `[...document.querySelectorAll('button')].find(b=>b.textContent==='Accept risk and continue')?.click()`,
    );
  };

  await open(html.id, "?version=2");
  const context = await frameContext("window.assetsReady===true");
  const artifactOrigin = await b.evaluate<string>("origin", context);
  assert.match(artifactOrigin, /^http:\/\/[0-9a-f]{32}\.artifact\.localhost:\d+$/);
  assert.equal(await b.evaluate("isSecureContext", context), true);
  assert.equal(
    await b.evaluate("location.href", context),
    `${artifactOrigin}/v/2/index.html`,
    "the published document has a stable address",
  );
  assert.equal(
    await b.evaluate("document.cookie", context),
    "",
    "the origin's grant is invisible to published scripts",
  );
  const state = (selector: string, id = context) =>
    b.evaluate<{ src: string; current: string; width: number }>(
      `(() => { const i=document.querySelector(${JSON.stringify(selector)}); return {src:i.getAttribute('src')??'',current:i.currentSrc,width:i.naturalWidth}; })()`,
      id,
    );
  const picture = `${artifactOrigin}/v/2/assets/pic.png`;
  for (const selector of ["#static", "#set", "#bound"]) {
    for (let attempt = 0; attempt < 50 && (await state(selector)).width !== 1; attempt++)
      await Bun.sleep(100);
    const image = await state(selector);
    assert.equal(image.current, picture, `${selector} loads its published address`);
    assert.equal(image.width, 1, `${selector} decodes`);
  }
  assert.equal((await state("#static")).src, "assets/pic.png", "authored markup is unchanged");
  await b.evaluate(`document.querySelector('#lazy').scrollIntoView()`, context);
  for (let attempt = 0; attempt < 50 && (await state("#lazy")).width !== 1; attempt++)
    await Bun.sleep(100);
  assert.equal((await state("#lazy")).current, picture, "lazy image loads when visible");
  assert.equal(await b.evaluate("window.json", context), '{"ok":true}');
  assert.match(await b.evaluate<string>("window.missing", context), /not a published file/);
  await b.evaluate("window.release()", context);
  assert.equal(
    await b.evaluate(`document.querySelector('#bound').hasAttribute('src')`, context),
    false,
  );
  assert.equal(await b.evaluate("window.fetched", context), '{"ok":true}');
  assert.deepEqual(await b.evaluate("window.ranged", context), [206, '"ok"']);
  assert.equal(await b.evaluate("window.fetchMissing", context), 404);
  assert.equal(await b.evaluate("window.worker", context), 2, "blob workers run");
  assert.equal(
    await b.evaluate("window.fileWorker", context),
    '{"ok":true}',
    "published workers run and read published files",
  );
  assert.equal(await b.evaluate("window.outside", context), "blocked", "outside fetch is blocked");
  const media = (selector: string) =>
    b.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)}).getAttribute('src') ?? ''`,
      context,
    );
  assert.equal(await media("#clip"), "media/clip.webm");
  assert.equal(await media("#boundClip"), `${artifactOrigin}/v/2/media/clip.webm`);
  assert.equal(await media("#sound source"), "media/sound.ogg");
  await b.evaluate("window.releaseMedia()", context);
  assert.equal(await media("#boundClip"), "");
  assert.equal(await b.evaluate("window.visits", context), "1");
  const backToTop = async () => {
    const { root } = await b.command("DOM.getDocument", { depth: -1, pierce: true });
    type Node = {
      attributes?: string[];
      children?: Node[];
      shadowRoots?: Node[];
      contentDocument?: Node;
    };
    const find = (node: Node): string[] | undefined => {
      if (node.attributes?.includes("Back to top")) return node.attributes;
      for (const child of [
        ...(node.children ?? []),
        ...(node.shadowRoots ?? []),
        ...(node.contentDocument ? [node.contentDocument] : []),
      ]) {
        const found = find(child);
        if (found) return found;
      }
    };
    return find(root as Node);
  };
  await b.evaluate("scrollTo(0, 0)", context);
  await Bun.sleep(300);
  assert.ok((await backToTop())?.includes("hidden"), "back to top waits for a scrolled page");
  await b.evaluate("scrollTo(0, innerHeight * 2)", context);
  for (let attempt = 0; attempt < 20 && (await backToTop())?.includes("hidden"); attempt++)
    await Bun.sleep(100);
  assert.ok(!(await backToTop())?.includes("hidden"), "back to top appears after a screen");
  const transfers = (id: number) =>
    b.evaluate<Record<string, number>>(
      `Object.fromEntries(performance.getEntriesByType('resource').map(e=>[new URL(e.name).pathname,e.transferSize]))`,
      id,
    );
  const cold = await transfers(context);
  assert.ok(cold["/v/2/assets/pic.png"] > 0, "the first visit downloads the image");
  assert.equal(
    await b.evaluate(
      `performance.getEntriesByType('resource').some(e=>e.name.includes('/api/artifact'))`,
      context,
    ),
    false,
    "published bytes never pass through the application",
  );
  await open(html.id, "?version=2");
  const warm = await frameContext("window.assetsReady===true&&window.visits==='2'");
  const reused = await transfers(warm);
  for (const path of ["/v/2/assets/pic.png", "/v/2/data/model.json", "/r3/utility.js"])
    assert.ok(path in reused, `${path} is requested by the page`);
  assert.equal(reused["/v/2/assets/pic.png"], 0, "the HTTP cache serves a repeated image");
  await open(html.id, "?version=1");
  const first = await frameContext("window.assetsReady===true");
  assert.equal(await b.evaluate("origin", first), artifactOrigin, "versions share one origin");
  assert.equal(await b.evaluate("window.visits", first), "3", "native storage persists");
  assert.equal(await b.evaluate("location.pathname", first), "/v/1/index.html");

  await open(files.id);
  const notes = await frameContext("!!document.querySelector('main h1')&&origin!==location.host");
  const notesOrigin = await b.evaluate<string>("origin", notes);
  assert.match(notesOrigin, /\.artifact\.localhost:\d+$/);
  assert.notEqual(notesOrigin, artifactOrigin, "each artifact has its own origin");
  assert.equal(await b.evaluate("document.querySelector('main h1').textContent", notes), "Notes");
  assert.equal(
    await b.evaluate(
      `fetch(${JSON.stringify(`${artifactOrigin}/v/2/data/model.json`)},{credentials:'include'}).then(r=>r.status,()=>'blocked')`,
      notes,
    ),
    "blocked",
    "one artifact cannot read another",
  );
  const port = new URL(running.settings.ownerUrl).port;
  const direct = (host: string, path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, { headers: { host, ...headers } });
  const artifactHost = new URL(artifactOrigin).host;
  const topLevel = await direct(artifactHost, "/v/2/data/model.json", {
    "sec-fetch-dest": "document",
  });
  assert.equal(topLevel.status, 403);
  assert.match(await topLevel.text(), /Open this artifact from AllGather/);
  const anonymous = await direct(artifactHost, "/v/2/data/model.json");
  assert.equal(anonymous.status, 401);
  assert.match(await anonymous.text(), /Preview session expired or unavailable/);
  const application = await direct(new URL(running.settings.ownerUrl).host, "/v/2/data/model.json");
  assert.notEqual(await application.text(), '{"ok":true}', "the application serves no content");

  await b.browserCommand("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloads,
  });
  await open(files.id);
  await b.until(`!!document.querySelector('a[download="data.bin"]')`);
  const href = await b.evaluate<string>(
    `document.querySelector('a[download="data.bin"]').getAttribute('href')`,
  );
  assert.match(href, /\/resource\?path=data\.bin$/);
  await b.evaluate(`document.querySelector('a[download="data.bin"]').click()`);
  for (let attempt = 0; attempt < 50 && !readdirSync(downloads).includes("data.bin"); attempt++)
    await Bun.sleep(100);
  assert.deepEqual(readFileSync(join(downloads, "data.bin")), binary);

  await open(html.id);
  await frameContext("window.assetsReady===true");
  await b.evaluate(`document.querySelector('[aria-label="Add comment"]').click()`);
  await b.until(`!!document.querySelector('textarea[aria-label="Comment"]')`);
  await b.evaluate(`document.querySelector('textarea[aria-label="Comment"]').focus()`);
  await b.command("Input.insertText", { text: "Send this with S." });
  await b.evaluate(`document.querySelector('textarea[aria-label="Comment"]').form.requestSubmit()`);
  await b.until(`!document.querySelector('textarea[aria-label="Comment"]')`);
  await b.evaluate(`document.querySelector('[aria-label="Hide discussion"]').click()`);
  await b.until(
    `!!document.querySelector('.r3-nav-handoff:not([aria-hidden="true"]) [data-artifact-handoff]')`,
  );
  await b.evaluate("document.activeElement?.blur()");
  await b.command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "S",
    code: "KeyS",
    text: "S",
    modifiers: 8,
  });
  await b.command("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "S",
    code: "KeyS",
    modifiers: 8,
  });
  await b.until(
    `[...document.querySelectorAll('[popover] code')].some(c=>c.textContent===${JSON.stringify(`allgather doc comments ${html.id}`)})`,
  );

  await running.workspace.dispatch(
    "docs_listen",
    {
      operation_key: crypto.randomUUID(),
      artifact_id: html.id,
      mode: "explicit",
      operator_kind: "agent",
      session_id: "assets-agent",
    },
    { ...owner, inlet: "api" },
  );
  await b.evaluate(`document.querySelector('[aria-label="Show discussion"]')?.click()`);
  await b.until(`document.body.innerText.includes('Agent ready')`);

  const tab = await b.browserCommand("Target.createTarget", {
    url: `${running.settings.ownerUrl}/`,
  });
  await Bun.sleep(1500);
  const locks = await b.evaluate<{ held: number; pending: number }>(
    `navigator.locks.query().then(s=>({held:s.held.filter(l=>l.name.startsWith('allgather-live-events')).length,pending:s.pending.filter(l=>l.name.startsWith('allgather-live-events')).length}))`,
  );
  assert.equal(locks.held, 1, "one tab holds the shared live event connection");
  await b.browserCommand("Target.closeTarget", { targetId: tab.targetId });

  await open(html.id);
  await frameContext("window.assetsReady===true");
  await b.evaluate(`document.querySelector('[aria-label="Add comment"]').click()`);
  await b.until(`!!document.querySelector('textarea[aria-label="Comment"]')`);
  const document = await b.command("DOM.getDocument");
  const upload = await b.command("DOM.querySelector", {
    nodeId: (document.root as { nodeId: number }).nodeId,
    selector: 'input[type="file"]',
  });
  const imagePath = join(root, "image.png");
  writeFileSync(imagePath, pixel);
  await b.command("DOM.setFileInputFiles", { nodeId: upload.nodeId, files: [imagePath] });
  await b.until(`document.querySelector('[aria-label="Edit image"]')?.disabled===false`);
  await b.evaluate(`document.querySelector('[aria-label="Edit image"]').click()`);
  await b.until(`!!document.querySelector('[aria-keyshortcuts="Enter Space"]')`);
  assert.equal(
    await b.evaluate(`document.querySelector('[aria-keyshortcuts="Enter Space"]').title`),
    "Save (Enter or Space)",
  );
  await b.evaluate(
    `document.querySelector('[aria-label="Image tools"]').closest('dialog, [role="dialog"]')?.focus()`,
  );
  await b.command("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: " ",
    code: "Space",
    text: " ",
  });
  await b.command("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
  await b.until(`!document.querySelector('[aria-label="Image tools"]')`);
  await browser.close();
  browser = await browserSession(executable, ["--test-third-party-cookie-phaseout"]);
  const isolated = browser;
  await isolated.command("Page.navigate", { url: running.settings.ownerUrl });
  await browserPasskeyLogin(isolated, await fixtureLoginLink(join(root, "state")));
  await isolated.command("Page.navigate", {
    url: `${running.settings.ownerUrl}/doc/${html.id}?version=2`,
  });
  await isolated.until(`!!document.querySelector('[data-artifact-title]')`);
  await Bun.sleep(300);
  await isolated.evaluate(
    `[...document.querySelectorAll('button')].find(b=>b.textContent==='Accept risk and continue')?.click()`,
  );
  await isolated.until(
    `(() => { const f=document.querySelector('iframe[name]'); return !!f&&!f.classList.contains('invisible')&&f.getAttribute('aria-hidden')!=='true'; })()`,
  );
  assert.match(
    await isolated.evaluate<string>(`document.querySelector('iframe[name]').src`),
    /^http:\/\/[0-9a-f]{32}\.artifact\.localhost:\d+\/(v\/2\/index\.html|r3\/enter\?)/,
  );
  assert.equal(
    await isolated.evaluate(`document.querySelector('iframe[name]').getAttribute('sandbox')`),
    "allow-scripts allow-same-origin allow-downloads allow-forms",
  );
  console.log(
    "Artifact assets browser passed: per-artifact origin, stable document address, unchanged markup, native src/srcset/lazy images, readAsset, bindImage, bindMedia, fetch() and Range, blob and published workers, blocked outside fetch, HTTP cache reuse on a repeat visit, native localStorage across versions, native Markdown, cross-artifact read refusal, top-level refusal, a connected preview in a separate process with third-party cookies blocked, back-to-top after one screen, native file download, S hand-off with hidden discussion, Agent ready label, one shared live event lock across tabs, and Space image save.",
  );
} finally {
  await browser?.close();
  await running.stop();
  rmSync(root, { recursive: true, force: true });
}
