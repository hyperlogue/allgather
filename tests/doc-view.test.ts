import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureBrowserCookie } from "../scripts/fixture-passkey.ts";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Operation, Principal } from "../shared/contracts.ts";
import type { Doc } from "../shared/docs.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

test("document routes revalidate published content before loading files or rendering patches", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-view-")),
    db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root });
  const origin = "https://owner.example",
    app = createApp(w, new Auth(db, origin), new Updates()),
    cookie = fixtureBrowserCookie(db);
  const owner: Principal = { kind: "owner", id: "owner", inlet: "browser", scopes: ["admin"] };
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(
      w,
      name,
      { ...input, operation_key: crypto.randomUUID() },
      owner,
    ) as Promise<T>;
  const read = async (path: string, etag?: string, session = cookie) =>
    app.fetch(
      new Request(origin + "/api/docs/" + path, {
        headers: { cookie: session, ...(etag ? { "if-none-match": etag } : {}) },
      }),
    );
  const cached = async (path: string) => {
    const first = await read(path);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toContain("private");
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect((await read(path, etag)).status).toBe(304);
    expect((await read(path, etag, "")).status).toBe(401);
    return etag;
  };
  try {
    const diff = await call<Doc>("docs_create", { kind: "diff" });
    const patch =
      "diff --git a/note.txt b/note.txt\n--- a/note.txt\n+++ b/note.txt\n@@ -1,2 +1,2 @@\n context\n-old\n+new\n";
    await call("docs_publish", {
      doc_id: diff.id,
      expected_seq: 0,
      content: { kind: "diff", patch },
    });
    const path = diff.id + "/versions/1/diff";
    const patches = spyOn(w.docs!.store, "patch");
    const etag = await cached(path);
    expect(patches).toHaveBeenCalledTimes(1);
    const context = path + "-context?path=note.txt&start=1&end=1";
    const rangeTag = await cached(context);
    expect(patches).toHaveBeenCalledTimes(2);
    expect((await read(context.replace("end=1", "end=2"), rangeTag)).status).toBe(404);
    expect((await read(path + "?theme=material", etag)).status).toBe(200);
    expect((await read(path.replace("/1/", "/2/"), etag)).status).toBe(404);
    expect((await read(diff.id + "/versions/1/files", "*")).status).toBe(400);
    patches.mockRestore();

    const files = await call<Doc>("docs_create", { kind: "files" });
    await call("docs_publish", {
      doc_id: files.id,
      expected_seq: 0,
      content: {
        kind: "files",
        files: [{ path: "note.txt", mediaType: "text/plain", base64: btoa("hello") }],
      },
    });
    const manifests = spyOn(w.docs!.store, "files");
    await cached(files.id + "/versions/1/files");
    expect(manifests).toHaveBeenCalledTimes(1);
    manifests.mockRestore();
    await cached(files.id + "/versions/1/source?path=note.txt");

    await call("doc_threads_add", {
      doc_id: files.id,
      input: { body: "Check this", target: { kind: "doc" } },
    });
    const detail = spyOn(w.docs!, "detail");
    for (const view of ["pending", "history"]) {
      const response = await read(files.id + "/comments/" + view);
      expect(response.status).toBe(200);
      const { text } = (await response.json()) as { text: string };
      expect(text).toContain("latest v1");
      expect(text).toContain("Check this");
    }
    expect(detail).not.toHaveBeenCalled();
    detail.mockRestore();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
