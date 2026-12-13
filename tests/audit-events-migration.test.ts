import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";
import type { Doc } from "../shared/docs.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const call = <T>(w: Workspace, name: Operation, input: Record<string, unknown>) =>
  withFixturePublisher(
    w,
    name,
    { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
    owner,
  ) as Promise<T>;
const publish = (w: Workspace, docId: string, seq: number, paths: string[]) =>
  call(w, "docs_publish", {
    doc_id: docId,
    expected_seq: seq,
    content: {
      kind: "files",
      files: paths.map((path) => ({
        path,
        mediaType: "text/plain",
        base64: btoa(`${path} ${seq}`),
      })),
    },
  });
const staleNames = (db: Database) =>
  db
    .query<{ name: string; sql: string | null }, []>("SELECT name,sql FROM sqlite_schema")
    .all()
    .filter(({ name, sql }) => /\b(version_files|audit_changes)\b/.test(`${name} ${sql}`));

test("version 61 file manifests and audit history move to doc_version_files and audit_events", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-table-names-"));
  const path = join(root, "data.sqlite");
  let db = openDatabase(path);
  try {
    let w = new Workspace(db, undefined, undefined, { dataDir: root });
    const doc = await call<Doc>(w, "docs_create", { kind: "files", title: "Manifest" });
    await publish(w, doc.id, 0, ["a.txt", "b.txt"]);
    const files = db.query("SELECT * FROM doc_version_files ORDER BY path").all();
    const audit = db.query("SELECT * FROM audit_events ORDER BY sequence").all();
    db.close();
    db = new Database(path);
    db.exec(`ALTER TABLE doc_version_files RENAME TO version_files;
      ALTER TABLE audit_events RENAME TO audit_changes;
      PRAGMA user_version=61;`);
    expect(staleNames(db)).not.toEqual([]);
    db.close();

    db = openDatabase(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(readdirSync(root).some((name) => name.startsWith("data.sqlite.before-v61-"))).toBe(true);
    expect(staleNames(db)).toEqual([]);
    expect(db.query("SELECT * FROM doc_version_files ORDER BY path").all()).toEqual(files);
    expect(db.query("SELECT * FROM audit_events ORDER BY sequence").all()).toEqual(audit);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    w = new Workspace(db, undefined, undefined, { dataDir: root });
    await publish(w, doc.id, 1, ["c.txt"]);
    expect(w.docs!.store.files(doc.id, 2).map((file) => file.path)).toEqual(["c.txt"]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
