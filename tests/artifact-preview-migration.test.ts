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
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };

test("version 41 stores drop resource versions without rewriting published files", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-resource-migration-"));
  const path = join(root, "state.sqlite");
  let db = openDatabase(path);
  const workspace = (database: typeof db) =>
    new Workspace(database, undefined, undefined, { dataDir: root });
  const caller =
    (w: Workspace) =>
    <T>(name: Operation, input: Record<string, unknown>) =>
      withFixturePublisher(
        w,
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
    const artifact = await call<Artifact>("docs_create", { kind: "files", title: "Model" });
    for (const seq of [0, 1])
      await call("docs_publish", { artifact_id: artifact.id, expected_seq: seq, content });
    db.close();
    const raw = new Database(path);
    raw.exec(
      "ALTER TABLE version_files ADD COLUMN resource_seq INTEGER CHECK (resource_seq BETWEEN 1 AND version_seq)",
    );
    raw.exec("PRAGMA user_version=41");
    raw.close();
    db = openDatabase(path);
    expect(readdirSync(root).filter((name) => name.includes(".before-v41-"))).toHaveLength(1);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    call = caller(workspace(db));
    expect(
      db
        .query("SELECT 1 FROM pragma_table_info('version_files') WHERE name = 'resource_seq'")
        .get(),
    ).toBeNull();
    const files = async (version_seq: number) =>
      (
        await call<{ path: string; hash: string }[]>("docs_files", {
          artifact_id: artifact.id,
          version_seq,
        })
      ).map(({ path, hash }) => ({ path, hash }));
    const [first, second] = [await files(1), await files(2)];
    expect(second).toEqual(first);
    await call("docs_publish", { artifact_id: artifact.id, expected_seq: 2, content });
    expect(await files(3)).toEqual(first);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
