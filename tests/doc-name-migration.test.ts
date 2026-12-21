import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDocNames } from "../server/doc-name-migration.ts";
import { openDatabase } from "../server/storage.ts";
import { migrateTableNames } from "../server/table-name-migration.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";
import type { Doc, DocDetail, DocThread } from "../shared/docs.ts";
import { restoreArtifactNames } from "./fixtures/artifact-names.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };

test("artifact tables, columns, kinds and audit history move to doc names", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-names-")),
    db = openDatabase(":memory:");
  const call = <T>(w: Workspace, name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  try {
    let w = new Workspace(db, undefined, undefined, { dataDir: root });
    const doc = await call<Doc>(w, "docs_create", { kind: "html", title: "Plan" });
    await call(w, "docs_publish", {
      doc_id: doc.id,
      expected_seq: 0,
      content: {
        kind: "html",
        files: [{ path: "index.html", mediaType: "text/html", base64: btoa("<h1>Plan</h1>") }],
      },
    });
    const thread = await call<DocThread>(w, "doc_threads_add", {
      doc_id: doc.id,
      input: { body: "Check", target: { kind: "doc" } },
    });
    restoreArtifactNames(db);
    db.exec(`PRAGMA ignore_check_constraints=ON;
      UPDATE entities SET kind=replace(kind,'doc','artifact') WHERE kind LIKE 'doc%';
      UPDATE threads SET target_kind='artifact' WHERE target_kind='doc';
      UPDATE audit_changes SET entity_type=replace(entity_type,'doc','artifact'),
        after_value=replace(after_value,'"doc_id"','"artifact_id"') WHERE entity_type LIKE 'doc%';
      PRAGMA ignore_check_constraints=OFF; PRAGMA user_version=57;`);
    expect(db.query("SELECT count(*) n FROM artifacts").get()).toEqual({ n: 2 });

    migrateDocNames(db);

    expect(
      db
        .query(
          "SELECT name FROM sqlite_schema WHERE name LIKE '%artifact%' OR sql LIKE '%artifact%'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db.query("SELECT DISTINCT kind FROM entities WHERE kind LIKE 'doc%' ORDER BY kind").all(),
    ).toEqual([
      { kind: "doc" },
      { kind: "doc_comment" },
      { kind: "doc_thread" },
      { kind: "doc_version" },
    ]);
    expect(
      db.query("SELECT count(*) n FROM audit_changes WHERE after_value LIKE '%artifact%'").get(),
    ).toEqual({ n: 0 });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 58 });
    migrateTableNames(db);
    w = new Workspace(db, undefined, undefined, { dataDir: root });
    const detail = await call<DocDetail>(w, "docs_get", { doc_id: doc.id });
    expect(detail.threads.map((t) => [t.id, t.target.kind])).toEqual([[thread.id, "doc"]]);
    await call(w, "doc_comments_add", { thread_id: thread.id, input: { body: "Still works" } });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
