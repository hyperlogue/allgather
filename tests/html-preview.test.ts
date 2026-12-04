import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlTemplates, prepareHtmlTemplate, templateUrl } from "../server/html-preview.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact } from "../shared/artifacts.ts";
import { operations, type Principal } from "../shared/contracts.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const splice = (template: Awaited<ReturnType<typeof prepareHtmlTemplate>>, url: string) =>
  JSON.parse(
    Buffer.concat([
      template.beforeUrl,
      Buffer.from(templateUrl(url)),
      template.afterUrl,
    ]).toString(),
  );

test("prepared HTML splices each scoped import URL into the escaped source", async () => {
  const html = '<!doctype html><!-- 🎨 "quoted" --><html><head><title>Nested</title></head></html>';
  const template = await prepareHtmlTemplate(Buffer.from(html));
  const url = 'https://preview.example/ctx/</script>"/r3/utility.js';
  expect(splice(template, url)).toBe(
    html.replace(
      "<head>",
      `<script type="importmap">${JSON.stringify({ imports: { "/r3/utility.js": url } })}</script><head>`,
    ),
  );
  expect(Buffer.from(template.beforeUrl).includes("</script")).toBe(false);
  const text = await prepareHtmlTemplate(Buffer.from("Only text"));
  expect(splice(text, "u")).toBe(
    'Only text<script type="importmap">{"imports":{"/r3/utility.js":"u"}}</script>',
  );
});

test("published local image sources move to cached static attributes", async () => {
  const html = [
    '<img id="a" src="assets/a.png?x=1&amp;y=2" alt="A">',
    '<img id="b" src="https://example.com/b.png">',
    '<img id="c" src="/c.png">',
    '<img id="d" src="data:image/png;base64,AA==">',
    '<img id="e" srcset="e-1x.png 1x, e-2x.png 2x" sizes="10vw">',
    '<img id="f" src="#frag">',
    '<picture><img id="g" src="g.png"></picture>',
  ].join("");
  const source = splice(await prepareHtmlTemplate(Buffer.from(html)), "u") as string;
  expect(source).toContain('<img id="a" alt="A" data-r3-static-src="assets/a.png?x=1&amp;y=2">');
  for (const id of ["b", "c", "d", "f"]) expect(source).toMatch(new RegExp(`<img id="${id}" src=`));
  expect(source).toContain(
    '<img id="e" sizes="10vw" data-r3-static-srcset="e-1x.png 1x, e-2x.png 2x">',
  );
  expect(source).toContain('<img id="g" data-r3-static-src="g.png">');
});

test("published local media sources and posters move to cached static attributes", async () => {
  const html = [
    '<video id="v" src="clips/a.mp4" poster="poster.png" controls></video>',
    '<video id="w" src="https://example.com/b.mp4" poster="/p.png"></video>',
    '<audio id="a"><source id="s" src="sound.ogg" type="audio/ogg"><source id="t" src="data:audio/ogg;base64,AA=="></audio>',
    '<div><source id="u" src="loose.ogg"></div>',
  ].join("");
  const source = splice(await prepareHtmlTemplate(Buffer.from(html)), "u") as string;
  expect(source).toContain(
    '<video id="v" controls data-r3-static-src="clips/a.mp4" data-r3-static-poster="poster.png">',
  );
  expect(source).toContain('<video id="w" src="https://example.com/b.mp4" poster="/p.png">');
  expect(source).toContain('<source id="s" type="audio/ogg" data-r3-static-src="sound.ogg">');
  expect(source).toContain('<source id="t" src="data:audio/ogg;base64,AA==">');
  expect(source).toContain('<source id="u" src="loose.ogg">');
});

test("templates are prepared once per blob and failed preparations retry", async () => {
  const templates = new HtmlTemplates();
  let reads = 0;
  const read = async () => {
    reads++;
    return Buffer.from("<p>cached</p>");
  };
  const [first, second] = await Promise.all([
    templates.get("hash", read),
    templates.get("hash", read),
  ]);
  expect(second).toBe(first);
  expect(reads).toBe(1);
  await expect(templates.get("broken", () => Promise.reject(new Error("gone")))).rejects.toThrow(
    "gone",
  );
  expect(await templates.get("broken", read)).toBeDefined();
  const small = new HtmlTemplates(1024);
  await small.get("big", async () => Buffer.alloc(600, 97));
  await small.get("big", read);
  expect(reads).toBe(3);
});

test("preview documents for every context reuse one prepared template", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-html-preview-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root }),
    app = "http://localhost:4390";
  const call = <T>(name: "artifacts_create" | "artifacts_publish", input: object) =>
    w.dispatch(
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  const html = '<html><head><title>Nested</title></head><body><img src="pic.png"></body></html>';
  const content = {
    kind: "files",
    files: [
      {
        path: "nested/é.html",
        mediaType: "text/html;charset=utf-8",
        base64: Buffer.from(html).toString("base64"),
      },
    ],
  };
  const transform = spyOn(HTMLRewriter.prototype, "transform");
  try {
    const artifact = await call<Artifact>("artifacts_create", { kind: "files", title: "Nested" });
    for (const expected_seq of [0, 1])
      await call("artifacts_publish", {
        artifact_id: artifact.id,
        expected_seq,
        listen: false,
        content,
      });
    const previews = w.artifacts!.previews;
    transform.mockClear();
    for (const seq of [1, 2, 2]) {
      const context = previews.create(artifact.id, seq, "nested/é.html", app, "blocked");
      const url = `${context.resourceRoot}nested/%C3%A9.html`;
      const response = await previews.fetch(
        new Request(url, { headers: { host: new URL(url).host, "sec-fetch-dest": "iframe" } }),
        new Set([app]),
      );
      const body = await response.text();
      const source = JSON.parse(/id="r3-document-source">([\s\S]*?)<\/script>/.exec(body)![1]!);
      const imports = JSON.stringify({ imports: { "/r3/utility.js": context.utilityUrl } });
      expect(source).toBe(
        html
          .replace("<head>", `<script type="importmap">${imports}</script><head>`)
          .replace('src="pic.png"', 'data-r3-static-src="pic.png"'),
      );
    }
    expect(transform).toHaveBeenCalledTimes(1);
  } finally {
    transform.mockRestore();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
