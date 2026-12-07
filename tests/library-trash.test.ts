import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact } from "../shared/artifacts.ts";
import type { Operation, Principal } from "../shared/contracts.ts";

test("keeping the latest publication makes an independent copy and honors the original Trash deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-trash-"));
  const db = openDatabase(":memory:");
  const actor: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  let now = new Date("2026-01-01T00:00:00Z");
  const workspace = (days: number) =>
    new Workspace(db, () => now, undefined, { dataDir: root, trashTtlDays: days });
  let w = workspace(7);
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    w.dispatch(name, { operation_key: randomUUID(), ...input }, actor) as Promise<T>;
  try {
    const a = await call<Artifact>("artifacts_create", { kind: "files", title: "Release brief" });
    for (const [i, content] of ["first", "second"].entries())
      await call("artifacts_publish", {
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
    await expect(
      call("artifacts_keep_latest", { artifact_id: a.id, expected_seq: 1 }),
    ).rejects.toThrow("latest version");
    const request = { artifact_id: a.id, expected_seq: 2, operation_key: "copy-v2" };
    const result = await call<{ replacementId: string }>("artifacts_keep_latest", request);
    expect(await call<typeof result>("artifacts_keep_latest", request)).toEqual(result);
    const store = w.artifacts!.store;
    expect(store.versions(result.replacementId).map((v) => v.contentHash)).toEqual([
      store.version(a.id, 2).contentHash,
    ]);
    expect(store.get(a.id).purgeAfter).toBe("2026-01-08T00:00:00.000Z");
    expect(w.graph.relations(`${result.replacementId}@1`)).toContainEqual(
      expect.objectContaining({ target_id: `${a.id}@2`, type: "originated_from" }),
    );
    w = workspace(1);
    now = new Date("2026-01-03T00:00:00Z");
    await w.artifacts!.sweep();
    expect(store.get(a.id).state).toBe("trashed");
    await call("artifacts_restore", { artifact_id: a.id });
    expect(store.get(a.id).purgeAfter).toBeNull();
    await call("artifacts_trash", { artifact_id: a.id });
    now = new Date("2026-01-04T00:00:00Z");
    expect(store.get(a.id).purgeAfter).toBe("2026-01-04T00:00:00.000Z");
    expect(w.artifacts!.usage.gc({ dryRun: true }).candidates.map((v) => v.id)).toEqual([a.id]);
    await w.artifacts!.sweep();
    expect(w.graph.entity(a.id).deleted_at).toBeTruthy();
    const file = store.files(result.replacementId, 1)[0];
    expect((await w.blobs!.read(file.hash)).toString()).toBe("second");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
