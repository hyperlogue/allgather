import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HtmlTemplates, prepareHtmlTemplate } from "../server/html-preview.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact } from "../shared/artifacts.ts";
import { operations, type Principal } from "../shared/contracts.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const splice = async (html: string, placement?: "first" | "last") => {
  const template = await prepareHtmlTemplate(Buffer.from(html), placement);
  return Buffer.concat([template.before, Buffer.from("[runtime]"), template.after]).toString();
};

test("the runtime is the only addition and runs before any published script", async () => {
  const head =
    '<!doctype html><!-- 🎨 "quoted" --><html lang="en"><head><script src="app.js"></script></head><body><img src="a.png" srcset="a.png 1x"><video src="clip.mp4" poster="p.png"></video></body></html>';
  expect(await splice(head)).toBe(head.replace("<head>", "<head>[runtime]"));
  expect(await splice("<html><body><script>early()</script></body></html>")).toBe(
    "<html>[runtime]<body><script>early()</script></body></html>",
  );
  expect(await splice("<script>first()</script><p>x</p>")).toBe(
    "[runtime]<script>first()</script><p>x</p>",
  );
  expect(await splice("Only text")).toBe("Only text[runtime]");
  expect(await splice("")).toBe("[runtime]");
  expect(await splice("<html><head></head><body><main>x</main></body></html>", "last")).toBe(
    "<html><head></head><body><main>x</main>[runtime]</body></html>",
  );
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

test("every version of unchanged bytes reuses one prepared template", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-html-preview-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root }),
    app = "http://localhost:4390";
  const call = <T>(name: "docs_create" | "docs_publish", input: object) =>
    withFixturePublisher(
      w,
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
    const artifact = await call<Artifact>("docs_create", { kind: "files", title: "Nested" });
    for (const expected_seq of [0, 1])
      await call("docs_publish", {
        artifact_id: artifact.id,
        expected_seq,
        listen: false,
        content,
      });
    const previews = w.artifacts!.previews;
    transform.mockClear();
    let cookie = "";
    for (const seq of [1, 2, 2]) {
      const context = previews.create(artifact.id, seq, "nested/é.html", app, "blocked");
      expect(context.documentUrl).toBe(`${context.origin}/v/${seq}/nested/%C3%A9.html`);
      const host = new URL(context.origin).host;
      const entered = await previews.fetch(
        new Request(`${context.enterUrl}${encodeURIComponent(`/v/${seq}/nested/%C3%A9.html`)}`, {
          headers: { host, "sec-fetch-dest": "iframe", cookie },
        }),
      );
      expect(entered.headers.get("location")).toBe(`/v/${seq}/nested/%C3%A9.html`);
      cookie = entered.headers.get("set-cookie")!.split(";")[0]!;
      const response = await previews.fetch(
        new Request(context.documentUrl, {
          headers: { host, "sec-fetch-dest": "iframe", cookie },
        }),
      );
      const body = await response.text();
      expect(body.replace(/<script src="\/r3\/runtime-[^>]*><\/script>/, "")).toBe(html);
      expect(body).toContain(`&quot;resourceRoot&quot;:&quot;${context.origin}/v/${seq}/&quot;`);
      expect(body).not.toContain("importmap");
    }
    expect(transform).toHaveBeenCalledTimes(1);
  } finally {
    transform.mockRestore();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
