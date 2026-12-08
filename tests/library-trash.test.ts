import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact, ArtifactDetail } from "../shared/artifacts.ts";
import type { Operation, Principal } from "../shared/contracts.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

test("keeping the latest publication makes an independent copy and honors the original Trash deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-trash-"));
  const db = openDatabase(":memory:");
  const actor: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  let now = new Date("2026-01-01T00:00:00Z");
  const workspace = (days: number) =>
    new Workspace(db, () => now, undefined, { dataDir: root, trashTtlDays: days });
  let w = workspace(7);
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(w, name, { operation_key: randomUUID(), ...input }, actor) as Promise<T>;
  try {
    const a = await call<Artifact>("docs_create", { kind: "files", title: "Release brief" });
    for (const [i, content] of ["first", "second"].entries())
      await call("docs_publish", {
        artifact_id: a.id,
        expected_seq: i,
        content: {
          kind: "files",
          files: [
            {
              path: "brief.txt",
              mediaType: "text/plain",
              base64: Buffer.from(content).toString("base64"),
            },
          ],
        },
      });
    await expect(call("docs_keep_latest", { artifact_id: a.id, expected_seq: 1 })).rejects.toThrow(
      "latest version",
    );
    const review = await call<{ id: string; labels: string[] }>("tasks_create", {
      title: "Are the release notes accurate?",
      review_version_id: `${a.id}@1`,
      assignee: { kind: "owner", id: "owner" },
    });
    expect(review.labels).toEqual(["review"]);
    expect(w.graph.relations(review.id)).toContainEqual(
      expect.objectContaining({ type: "references", target_id: `${a.id}@1` }),
    );
    const thread = await call<{ id: string }>("doc_threads_add", {
      artifact_id: a.id,
      input: { body: "Check wording", target: { kind: "artifact" } },
    });
    const get = (id: string) =>
      w.dispatch("docs_get", { artifact_id: id }, actor) as Promise<ArtifactDetail>;
    expect((await get(a.id)).openWork?.map((item) => item.id).sort()).toEqual(
      [review.id, thread.id].sort(),
    );
    const request = { artifact_id: a.id, expected_seq: 2, operation_key: "copy-v2" };
    const result = await call<{ replacementId: string }>("docs_keep_latest", request);
    expect(await call<typeof result>("docs_keep_latest", request)).toEqual(result);
    const store = w.artifacts!.store;
    expect(store.versions(result.replacementId).map((v) => v.contentHash)).toEqual([
      store.version(a.id, 2).contentHash,
    ]);
    expect(store.get(a.id).purgeAfter).toBe("2026-01-08T00:00:00.000Z");
    expect(w.graph.relations(`${result.replacementId}@1`)).toContainEqual(
      expect.objectContaining({ target_id: `${a.id}@2`, type: "originated_from" }),
    );
    expect(w.graph.entity(`${a.id}@1`).in_trash).toBe(true);
    await expect(
      call("links_add", { source_id: review.id, target_id: a.id, type: "relates_to" }),
    ).rejects.toThrow("Recover");
    w = workspace(1);
    now = new Date("2026-01-03T00:00:00Z");
    await w.artifacts!.sweep();
    expect(store.get(a.id).state).toBe("trashed");
    await call("docs_restore", { artifact_id: a.id });
    expect(store.get(a.id).purgeAfter).toBeNull();
    await call("docs_trash", { artifact_id: a.id });
    now = new Date("2026-01-04T00:00:00Z");
    expect(store.get(a.id).purgeAfter).toBe("2026-01-04T00:00:00.000Z");
    expect(w.artifacts!.usage.gc({ dryRun: true }).candidates.map((v) => v.id)).toEqual([a.id]);
    await w.artifacts!.sweep();
    expect(w.graph.entity(a.id).deleted_at).toBeTruthy();
    const links = (await get(result.replacementId)).originalWork;
    expect(links).toContainEqual(expect.objectContaining({ id: thread.id, deleted: true }));
    expect(links).toContainEqual(expect.objectContaining({ id: review.id, deleted: false }));
    const file = store.files(result.replacementId, 1)[0];
    expect((await w.blobs!.read(file.hash)).toString()).toBe("second");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("one failed Trash purge does not block other purges or upload cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-trash-sweep-"));
  const db = openDatabase(":memory:");
  const actor: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  let now = new Date("2026-01-01T00:00:00Z");
  const w = new Workspace(db, () => now, undefined, { dataDir: root, trashTtlDays: 1 });
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(w, name, { operation_key: randomUUID(), ...input }, actor) as Promise<T>;
  try {
    const docs: Artifact[] = [];
    for (const title of ["Broken", "Healthy"]) {
      const doc = await call<Artifact>("docs_create", { kind: "page", title });
      await call("docs_trash", { artifact_id: doc.id });
      docs.push(doc);
    }
    const artifacts = w.artifacts!,
      store = artifacts.store,
      remove = store.delete.bind(store);
    store.delete = (id: string) => {
      if (id === docs[0].id) throw new Error("disk unavailable");
      remove(id);
    };
    const uploads = spyOn(artifacts, "sweepUploads");
    now = new Date("2026-01-03T00:00:00Z");
    await expect(artifacts.sweep()).rejects.toThrow(`${docs[0].id}: disk unavailable`);
    expect(store.get(docs[0].id).state).toBe("trashed");
    expect(w.graph.entity(docs[1].id).deleted_at).toBeTruthy();
    expect(uploads).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
