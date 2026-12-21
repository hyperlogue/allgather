import { afterEach, expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Principal, Project } from "../shared/contracts.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-project-readme-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  return (docs = true) => {
    const db = openDatabase(join(dataDir, "allgather.sqlite"));
    cleanup.push(() => db.close());
    return new Workspace(db, undefined, undefined, docs ? { dataDir } : {});
  };
}

test("creation provisions one editable, registered Page and rechecks document access on replay", async () => {
  const w = fixture()();
  const input = { name: "Canvas", body: "An intro", operation_key: "canvas" };
  const writer: Principal = {
    id: "writer",
    kind: "client",
    inlet: "api",
    resources: { project_ids: "*", machine_ids: [], unassigned: false },
    scopes: ["projects:write", "projects:read", "docs:read"],
  };
  const project = w.execute("projects_create", input, writer) as Project;
  const id = project.readme_doc_id;
  ok(id && w.docs);
  expect(w.execute("projects_create", input, writer)).toEqual(project);
  expect(w.graph.entity(id)).toMatchObject({ kind: "doc", project_id: project.id });
  expect(w.docs.store.get(id)).toMatchObject({
    kind: "page",
    isProjectReadme: true,
    title: "Canvas · README",
    state: "active",
    projectId: project.id,
    createdAt: project.created_at,
    updatedAt: project.created_at,
  });
  const page = w.docs.store.pages.read(id);
  expect(page.revision).toBe(0);
  expect(page.blocks).toMatchObject([
    { type: "heading", props: { level: 1 }, content: [{ text: "Canvas" }] },
    { type: "paragraph", content: [{ text: "An intro" }] },
    { type: "heading", props: { level: 2 }, content: [{ text: "Key documents" }] },
    { type: "paragraph", content: [] },
  ]);
  const limited: Principal = { ...writer, scopes: ["projects:write", "projects:read"] };
  for (const result of [
    w.execute("projects_create", input, limited),
    w.execute("projects_get", { project_id: project.id }, limited),
    ...(w.execute("projects_list", {}, limited) as Project[]),
  ])
    expect(result).toMatchObject({ readme_doc_id: null });
  await w.dispatch(
    "docs_page_edit",
    {
      doc_id: id,
      expected_revision: page.revision,
      operation_key: "edit",
      edits: [
        {
          op: "update",
          id: page.blocks[1].id,
          block: { type: "paragraph", content: "A better intro" },
        },
      ],
    },
    owner,
  );
  const updated = w.execute(
    "projects_update",
    {
      project_id: project.id,
      name: "Canvas 2",
      body: "New description",
      expected_revision: project.revision,
      operation_key: "rename",
    },
    owner,
  ) as Project;
  expect(updated.readme_doc_id).toBe(id);
  expect(w.docs.store.pages.text(id)).toContain("A better intro");
  expect(w.all("SELECT id FROM docs WHERE project_id=?", project.id)).toEqual([{ id }]);
});

test("a project README cannot be trashed or replaced by keeping a snapshot", async () => {
  const w = fixture()();
  const doc_id = w.fallbackProject().readme_doc_id;
  ok(doc_id && w.docs);
  await expect(w.dispatch("docs_trash", { doc_id, operation_key: "trash" }, owner)).rejects.toThrow(
    "README",
  );
  await expect(
    w.dispatch(
      "docs_keep_latest",
      {
        doc_id,
        operation_key: "replace",
        expected_seq: 0,
        expected_revision: 0,
        snapshot_current: true,
      },
      owner,
    ),
  ).rejects.toThrow("README");
  expect(w.docs.store.get(doc_id).state).toBe("active");
  expect(w.docs.store.versions(doc_id)).toEqual([]);
  expect(w.docs.store.list().map((doc) => doc.id)).toEqual([doc_id]);
});

test("an upgrade provisions archived, active and fallback projects without adopting same-title Pages", () => {
  const open = fixture();
  const before = open();
  const active = before.execute(
    "projects_create",
    { name: "Active", operation_key: "active" },
    owner,
  ) as Project;
  const archived = before.execute(
    "projects_create",
    { name: "Past", operation_key: "past" },
    owner,
  ) as Project;
  ok(before.docs && active.readme_doc_id);
  const original = before.docs.store.pages.read(active.readme_doc_id);
  before.execute(
    "projects_archive",
    {
      project_id: archived.id,
      expected_revision: archived.revision,
      operation_key: "archive",
    },
    owner,
  );
  const ids = [active.id, archived.id, before.fallbackProject().id];
  before.db.exec("DROP TABLE project_readmes; PRAGMA user_version=67;");
  before.db.close();
  const withoutDocs = open(false);
  expect(withoutDocs.project(active.id).readme_doc_id).toBeNull();
  withoutDocs.db.close();
  const after = open();
  expect(after.one<{ user_version: number }>("PRAGMA user_version")).toEqual({
    user_version: SCHEMA_VERSION,
  });
  const readmes = ids.map((id) => after.project(id).readme_doc_id);
  expect(readmes).not.toContain(active.readme_doc_id);
  for (const [index, id] of readmes.entries()) {
    ok(id);
    expect(after.docs?.store.get(id)).toMatchObject({ projectId: ids[index], kind: "page" });
  }
  expect(after.docs?.store.pages.read(active.readme_doc_id)).toEqual(original);
  after.db.close();
  const reopened = open();
  expect(ids.map((id) => reopened.project(id).readme_doc_id)).toEqual(readmes);
  expect(reopened.all("SELECT id FROM docs")).toHaveLength(ids.length * 2);
  expect(reopened.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("a failed README registration rolls back the entire project operation", () => {
  const w = fixture()();
  w.db.exec(
    "CREATE TEMP TRIGGER reject_document BEFORE INSERT ON doc_entities BEGIN SELECT RAISE(ABORT,'test abort'); END",
  );
  const input = { name: "Retry", operation_key: "retry" };
  expect(() => w.execute("projects_create", input, owner)).toThrow("test abort");
  expect(w.all("SELECT id FROM docs")).toEqual([{ id: w.fallbackProject().readme_doc_id }]);
  expect(w.one("SELECT id FROM projects WHERE name='Retry'")).toBeNull();
  w.db.exec("DROP TRIGGER reject_document");
  expect((w.execute("projects_create", input, owner) as Project).readme_doc_id).toBeString();
});
