import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact } from "../shared/artifacts.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };

test("version 40 stores gain resource versions without rewriting published files", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-resource-migration-"));
  const path = join(root, "state.sqlite");
  let db = openDatabase(path);
  const workspace = (database: typeof db) =>
    new Workspace(database, undefined, undefined, { dataDir: root });
  const caller =
    (w: Workspace) =>
    <T>(name: Operation, input: Record<string, unknown>) =>
      w.dispatch(
        name,
        { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
        owner,
      ) as Promise<T>;
  const content = {
    kind: "files",
    files: [{ path: "model.bin", mediaType: "application/octet-stream", base64: "bW9kZWw=" }],
  };
  try {
    let call = caller(workspace(db));
    const artifact = await call<Artifact>("artifacts_create", { kind: "files", title: "Model" });
    for (const seq of [0, 1])
      await call("artifacts_publish", { artifact_id: artifact.id, expected_seq: seq, content });
    db.close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE version_files DROP COLUMN resource_seq");
    raw.exec("PRAGMA user_version=40");
    raw.close();
    db = openDatabase(path);
    expect(readdirSync(root).filter((name) => name.includes(".before-v40-"))).toHaveLength(1);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    call = caller(workspace(db));
    const seqs = async (version_seq: number) =>
      (
        await call<{ resourceSeq: number }[]>("artifacts_files", {
          artifact_id: artifact.id,
          version_seq,
        })
      ).map((file) => file.resourceSeq);
    expect([await seqs(1), await seqs(2)]).toEqual([[1], [2]]);
    await call("artifacts_publish", { artifact_id: artifact.id, expected_seq: 2, content });
    expect(await seqs(3)).toEqual([2]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
