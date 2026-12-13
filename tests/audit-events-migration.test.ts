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

test("version 61 per-file audit rows collapse into one publish event per version", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-publish-events-"));
  const path = join(root, "data.sqlite");
  let db = openDatabase(path);
  const events = () =>
    db
      .query<Record<string, unknown>, []>(
        "SELECT operation_id,entity_type,entity_id,change_kind,project_id,task_id,related_task_id,before_value,after_value FROM audit_events ORDER BY operation_id,entity_type,entity_id,change_kind",
      )
      .all();
  try {
    const w = new Workspace(db, undefined, undefined, { dataDir: root });
    const doc = await call<Doc>(w, "docs_create", { kind: "files", title: "Manifest" });
    await publish(w, doc.id, 0, ["a.txt", "b.txt", "c.txt"]);
    await publish(w, doc.id, 1, ["d.txt"]);
    const [first, second] = db
      .query<{ operation_id: string; after_value: string }, []>(
        "SELECT operation_id,after_value FROM audit_events WHERE entity_type='doc_versions' ORDER BY sequence",
      )
      .all();
    expect(
      db.query("SELECT count(*) n FROM audit_events WHERE entity_type='doc_versions'").get(),
    ).toEqual({ n: 2 });
    const current = events();
    db.close();

    db = new Database(path);
    db.exec(`CREATE TEMP TABLE publish_events AS SELECT * FROM audit_events WHERE change_kind='publish';
      DELETE FROM audit_events WHERE change_kind='publish';
      INSERT INTO audit_events(operation_id,entity_type,entity_id,change_kind,project_id,after_value)
        SELECT operation_id,'doc_versions',entity_id,'insert',project_id,json_set(after_value,'$.published_at',NULL)
        FROM temp.publish_events;
      INSERT INTO audit_events(operation_id,entity_type,entity_id,change_kind,project_id,after_value)
        SELECT p.operation_id,'version_files',f.doc_id||'@'||f.version_seq||':'||f.path,'insert',p.project_id,
          json_object('doc_id',f.doc_id,'version_seq',f.version_seq,'doc_kind',f.doc_kind,'path',f.path,
            'media_type',f.media_type,'blob_hash',f.blob_hash,'rendered_blob_hash',f.rendered_blob_hash,
            'renderer_revision',f.renderer_revision)
        FROM temp.publish_events p JOIN doc_version_files f ON f.doc_id||'@'||f.version_seq=p.entity_id;
      INSERT INTO audit_events(operation_id,entity_type,entity_id,change_kind,project_id,before_value,after_value)
        SELECT operation_id,'doc_versions',entity_id,'update',project_id,json_set(after_value,'$.published_at',NULL),after_value
        FROM temp.publish_events;`);
    db.query("DELETE FROM audit_events WHERE entity_type='doc_versions' AND operation_id=?").run(
      second.operation_id,
    );
    expect(
      db
        .query(
          "SELECT entity_type,change_kind,count(*) n FROM audit_events WHERE entity_type LIKE '%version%' GROUP BY 1,2 ORDER BY 1,2",
        )
        .all(),
    ).toEqual([
      { entity_type: "doc_versions", change_kind: "insert", n: 1 },
      { entity_type: "doc_versions", change_kind: "update", n: 1 },
      { entity_type: "version_files", change_kind: "insert", n: 4 },
    ]);
    db.exec(`ALTER TABLE doc_version_files RENAME TO version_files;
      ALTER TABLE audit_events RENAME TO audit_changes;
      PRAGMA user_version=61;`);
    db.close();

    db = openDatabase(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    const summary = JSON.stringify({ doc_id: doc.id, seq: 2, kind: "files", file_count: 1 });
    expect(events()).toEqual(
      current.map((event) =>
        event.operation_id === second.operation_id && event.change_kind === "publish"
          ? { ...event, after_value: summary }
          : event,
      ),
    );
    expect(JSON.parse(first.after_value)).toMatchObject({ seq: 1, file_count: 3 });
    expect(db.query("SELECT count(*) n FROM doc_version_files").get()).toEqual({ n: 4 });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
