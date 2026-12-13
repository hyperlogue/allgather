import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLBundle } from "bun";
import { docAssetsPlugin } from "../scripts/doc-assets.ts";
import { loadAssets, watchAssets } from "../server/assets.ts";

async function script(handler: (request: Request) => Promise<Response>) {
  const html = await (await handler(new Request("http://localhost/"))).text();
  const source = html.match(/src="(\/[^"]+\.js)"/)?.[1];
  if (!source) throw new Error(`No script in ${html}`);
  return (await handler(new Request(`http://localhost${source}`))).text();
}

test("watched browser assets rebuild after a source edit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "allgather-assets-"));
  const entry = join(directory, "main.ts");
  writeFileSync(entry, 'document.title = "first-build";\n');
  writeFileSync(
    join(directory, "index.html"),
    '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>\n',
  );
  const bundle = (await import(join(directory, "index.html"))).default as HTMLBundle;
  const unwatch = watchAssets(directory, [bundle]);
  try {
    const handler = await loadAssets(bundle);
    const index = () => handler(new Request("http://localhost/")).then((r) => r.text());
    const first = await index();
    expect(await script(handler)).toContain("first-build");
    writeFileSync(entry, "document.title = (;\n");
    let failure: Response | undefined;
    for (let attempt = 0; attempt < 100 && failure?.status !== 500; attempt++) {
      await Bun.sleep(50);
      failure = await handler(new Request("http://localhost/"));
    }
    expect(failure?.status).toBe(500);
    writeFileSync(entry, 'document.title = "second-build";\n');
    let rebuilt = "";
    for (let attempt = 0; attempt < 100 && !rebuilt.includes("second-build"); attempt++) {
      await Bun.sleep(50);
      rebuilt = await script(handler).catch(() => "");
    }
    expect(rebuilt).toContain("second-build");
    expect(await index()).not.toBe(first);
  } finally {
    unwatch();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("module-relative assets resolve under nested document routes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "allgather-assets-"));
  writeFileSync(join(directory, "mark.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(
    join(directory, "main.ts"),
    'import mark from "./mark.svg";\ndocument.title = mark;\n',
  );
  writeFileSync(
    join(directory, "index.html"),
    '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>\n',
  );
  try {
    const bundle = (await import(join(directory, "index.html"))).default as HTMLBundle;
    const handler = await loadAssets(bundle, (path) => /^\/nested\/[^/]+$/.test(path));
    const html = await (await handler(new Request("http://localhost/nested/item"))).text();
    const source = html.match(/src="(\/[^"]+\.js)"/)?.[1];
    const code = await (await handler(new Request(`http://localhost${source}`))).text();
    const mark = code.match(/[\w-]+\.svg/)?.[0];
    expect(mark).toBeDefined();
    const response = await handler(new Request(`http://localhost/nested/${mark}`));
    expect(response.headers.get("content-type")).toContain("svg");
    const missing = await handler(new Request("http://localhost/callback?code=x"));
    expect([missing.status, missing.headers.get("content-type")]).toEqual([
      404,
      "text/plain; charset=utf-8",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("viewer hints and immutable caching apply to fingerprinted assets only", async () => {
  const directory = mkdtempSync(join(tmpdir(), "allgather-assets-"));
  const file = (name: string, loader: "html" | "js" | "css", text: string) => {
    const path = join(directory, name);
    writeFileSync(path, text);
    return {
      path,
      loader,
      isEntry: loader === "html",
      headers: {
        etag: name,
        "content-type": loader === "js" ? "text/javascript" : `text/${loader}`,
      },
    };
  };
  try {
    const script = "document.title = 'example';\n".repeat(100);
    const viewer = file(
      "viewer.html",
      "html",
      '<head><link rel="stylesheet" href="./chunk-abcdef12.css"><script src="./chunk-12345678.js"></script><script src="plain.js"></script></head>',
    );
    const host = file("index.html", "html", "<head></head>");
    const bundle = {
      index: viewer.path,
      files: [
        viewer,
        file("chunk-abcdef12.css", "css", "body{}"),
        file("chunk-12345678.js", "js", script),
        file("chunk-87654321.js", "js", ""),
        file("plain.js", "js", ""),
      ],
    };
    const serve = await loadAssets({ index: host.path, files: [host] }, undefined, bundle);
    const index = await serve(new Request("http://localhost/"));
    expect(index.headers.get("cache-control")).toBe("no-cache");
    const html = await index.text();
    expect(html).toContain('name="doc-asset" content="/chunk-abcdef12.css"');
    expect(html).toContain('name="doc-asset" content="/chunk-12345678.js"');
    expect(html).not.toContain("plain.js");
    expect(html).not.toContain("chunk-87654321.js");
    const assets = await loadAssets(bundle);
    const fetchScript = (encoding: string, method = "GET") =>
      assets(
        new Request("http://localhost/chunk-12345678.js", {
          method,
          headers: { "accept-encoding": encoding },
        }),
      );
    const encoded = await fetchScript("br, gzip");
    expect(encoded.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(encoded.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(await encoded.bytes()))).toBe(script);
    const head = await fetchScript("gzip", "HEAD");
    expect(head.headers.get("content-encoding")).toBe("gzip");
    expect(head.body).toBeNull();
    const identity = await fetchScript("gzip;q=0");
    expect(identity.headers.get("vary")).toBe("Accept-Encoding");
    expect(identity.headers.has("content-encoding")).toBe(false);
    expect(await identity.text()).toBe(script);
    const plain = await assets(new Request("http://localhost/plain.js"));
    expect(plain.headers.get("cache-control")).toBe("no-cache");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the embedded viewer serves its editor and all deferred modules by browser URL", async () => {
  const directory = mkdtempSync(join(tmpdir(), "allgather-viewer-"));
  try {
    const entry = join(directory, "viewer.ts");
    const viewer = join(import.meta.dir, "../web/doc.html");
    writeFileSync(entry, `export { default } from ${JSON.stringify(viewer)};`);
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      plugins: [await docAssetsPlugin()],
      outdir: directory,
    });
    expect(result.success).toBe(true);
    const bundle = (await import(join(directory, "viewer.js"))).default as HTMLBundle;
    for (const file of bundle.files ?? []) file.path = join(directory, file.path);
    const serve = await loadAssets(bundle);
    const html = await (await serve(new Request("http://localhost/"))).text();
    const main = html.match(/src="(\/[^"]+\.js)"/)?.[1];
    if (!main) throw new Error("Missing viewer script");
    const pending = new Set([main]);
    for (const path of pending) {
      const response = await serve(new Request(`http://localhost${path}`));
      expect(response.headers.get("content-type")).toContain("javascript");
      const source = await response.text();
      for (const [, child] of source.matchAll(/import\("\.(\/[^"]+\.js)"\)/g)) {
        pending.add(child);
      }
    }
    expect(pending.size).toBeGreaterThan(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
