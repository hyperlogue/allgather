import { afterEach, expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type Operation,
  operations,
  type Principal,
  type Project,
  type ProjectDeletePreview,
  type Repository,
  type Task,
} from "../shared/contracts.ts";
import type { Doc } from "../shared/docs.ts";
import { redIcon } from "./fixtures/project-icons.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function setup() {
  const db = openDatabase(":memory:");
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-project-deletion-"));
  cleanup.push(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const w = new Workspace(db, undefined, undefined, { dataDir });
  const call = <T = Record<string, unknown>>(
    name: Operation,
    input: Record<string, unknown>,
    principal = owner,
  ) =>
    w.execute(
      name,
      { ...(operations[name].write && { operation_key: randomUUID() }), ...input },
      principal,
    ) as T;
  const source = call<Project>("projects_create", {
    name: "Source",
    icon: { media_type: "image/png", base64: redIcon },
  });
  const other = call<Project>("projects_create", { name: "Other" });
  const preview = (principal = owner) =>
    call<ProjectDeletePreview>("projects_delete_preview", { project_id: source.id }, principal);
  const deletion = () => ({
    project_id: source.id,
    expected_revision: w.project(source.id).revision,
    confirm_slug: source.slug,
    preview_token: preview().preview_token,
    operation_key: "delete-project",
  });
  const repo = (name: string) =>
    call<Repository>("repositories_create", {
      name,
      project_id: source.id,
      upstream_url: `https://example.invalid/${name}.git`,
      sync_enabled: false,
    });
  return { w, call, source, other, preview, deletion, repo };
}

test("new project deletion checks slug and revision, removes the icon and README and replays exactly once", () => {
  const { w, call, source, preview, deletion } = setup();
  const readme = source.readme_doc_id;
  ok(readme);
  expect(preview()).toMatchObject({
    tasks: 0,
    documents: 1,
    sessions: 0,
    repositories: 0,
    links: 0,
  });
  const input = deletion();
  expect(() => call("projects_delete", { ...input, project_id: source.name })).toThrow(
    "project ID",
  );
  expect(() => call("projects_delete", { ...input, confirm_slug: "OTHER" })).toThrow("slug");
  expect(() => call("projects_delete", { ...input, expected_revision: 2 })).toThrow("revision");
  const result = call("projects_delete", input);
  expect(result).toMatchObject({ id: source.id, deleted: true });
  expect(call<typeof result>("projects_delete", input)).toEqual(result);
  expect(() => call("projects_delete", { ...input, confirm_slug: "OTHER" })).toThrow("key");
  expect(() => w.project(source.id)).toThrow("not found");
  expect(w.one("SELECT 1 FROM project_icons WHERE project_id=?", source.id)).toBeNull();
  expect(w.one("SELECT 1 FROM project_readmes WHERE project_id=?", source.id)).toBeNull();
  expect(w.one("SELECT 1 FROM docs WHERE id=?", readme)).toBeNull();
  expect(() => w.graph.entity(readme)).toThrow("not found");
  expect(() => w.graph.entity(source.id)).toThrow("not found");
  expect(
    w.all(
      "SELECT change_kind FROM audit_events WHERE entity_type='projects' AND entity_id=? ORDER BY sequence",
      source.id,
    ),
  ).toEqual([{ change_kind: "insert" }, { change_kind: "delete" }]);
  expect(w.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("deletion removes the archived project's task tree, live and trashed documents, and graph history without deleting neighbors", async () => {
  const { w, call, source, other, preview, deletion } = setup();
  const parent = call<Task>("tasks_create", { project_id: source.id, title: "Root" });
  const child = call<Task>("tasks_create", { parent_id: parent.id, title: "Child" });
  call("sessions_declare", { target_session_id: "observer", project_id: other.id });
  call(
    "tasks_watch",
    { task_id: child.id, session_id: "observer", operator_kind: "agent" },
    { ...owner, inlet: "api" },
  );
  const comment = call<{ id: string }>("task_comments_add", { task_id: child.id, body: "Private" });
  expect(w.one("SELECT 1 FROM task_watch_updates WHERE task_id=?", child.id)).toBeTruthy();
  const survivor = call<Task>("tasks_create", { project_id: other.id, title: "Keep me" });
  const blocked = call<Task>("tasks_block", {
    task_id: survivor.id,
    expected_revision: survivor.revision,
    waiting_on: "task",
    waiting_on_task_id: child.id,
    body: "Dependency",
  });
  const page = () =>
    w.dispatch(
      "docs_create",
      { kind: "page", project_id: source.id, operation_key: randomUUID() },
      owner,
    ) as Promise<Doc>;
  const live = await page(),
    trash = await page(),
    retired = await page();
  for (const doc of [trash, retired])
    await w.dispatch("docs_trash", { doc_id: doc.id, operation_key: randomUUID() }, owner);
  await w.dispatch("docs_delete", { doc_id: retired.id, operation_key: randomUUID() }, owner);
  const watch = w.docs?.watches.open(live.id, owner, { watcher_name: "observer" }, 0);
  for (const id of [source.id, comment.id, live.id])
    call("links_add", { source_id: survivor.id, target_id: id, type: "references" });
  call("projects_archive", { project_id: source.id, expected_revision: source.revision });
  const counts = {
    tasks: 2,
    documents: 3,
    sessions: 0,
    repositories: 0,
    links: 3,
    external_blockers: 1,
  };
  expect(preview()).toMatchObject(counts);
  expect(call("projects_delete", deletion())).toMatchObject(counts);
  expect(w.docs?.watches.current(live.id)).toBeUndefined();
  expect(await watch?.result).toEqual({ result: "deleted" });
  for (const id of [source.id, parent.id, child.id, comment.id, live.id, trash.id, retired.id])
    expect(() => w.graph.entity(id)).toThrow("not found");
  expect(w.one("SELECT 1 FROM docs WHERE id IN (?,?)", live.id, trash.id)).toBeNull();
  expect(w.one("SELECT 1 FROM tasks WHERE project_id=?", source.id)).toBeNull();
  expect(w.one("SELECT 1 FROM task_watch_updates WHERE task_id=?", child.id)).toBeNull();
  expect(w.one("SELECT 1 FROM worker_registrations WHERE doc_id=?", child.id)).toBeNull();
  expect(w.sessions.get("observer").project_ids).toEqual([other.id]);
  expect(w.task(survivor.id)).toMatchObject({
    status: "open",
    dependencies: [],
    revision: blocked.revision + 1,
  });
  expect(w.graph.relations(survivor.id)).toEqual([]);
  const replacement = call<Project>("projects_create", { name: source.name, slug: source.slug });
  expect(call<Task>("tasks_create", { project_id: replacement.id, title: "Fresh" }).id).toBe(
    `${source.slug}-3`,
  );
  expect(w.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("deletion follows current task ownership when legacy rows predate a project move", () => {
  const { w, call, source, other, deletion } = setup();
  const removed = call<Task>("tasks_create", { project_id: source.id, title: "Delete" });
  const retained = call<Task>("tasks_create", { project_id: other.id, title: "Keep" });
  for (const [task, original] of [
    [removed, other],
    [retained, source],
  ] as const)
    w.run(
      `INSERT INTO legacy_tasks(id,project_id,title,description,kind,status,priority,revision,created_at,updated_at)
      VALUES(?,?,?,'','task','open',1,1,?,?)`,
      task.id,
      original.id,
      task.title,
      task.created_at,
      task.updated_at,
    );
  w.run("INSERT INTO legacy_dependencies(task_id,depends_on) VALUES(?,?)", retained.id, removed.id);
  call("projects_delete", deletion());
  expect(w.all("SELECT id,project_id FROM legacy_tasks")).toEqual([
    { id: retained.id, project_id: other.id },
  ]);
  expect(w.task(retained.id)).toMatchObject({ title: "Keep" });
  expect(w.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("only exclusive sessions and repositories are deleted, with links to shared resources removed", () => {
  const { w, call, source, other, preview, deletion, repo } = setup();
  const exclusive = repo("exclusive"),
    shared = repo("shared");
  call("repositories_attach", {
    repository_id: shared.id,
    project_id: other.id,
    path_prefixes: ["shared"],
  });
  for (const project of [source, other])
    call("sessions_declare", { target_session_id: "shared", project_id: project.id });
  call("sessions_declare", { target_session_id: "single", project_id: source.id });
  const single = w.sessions.get("single");
  call("links_add", { source_id: single.id, target_id: exclusive.id, type: "related" });
  expect(preview()).toMatchObject({ repositories: 1, sessions: 1, links: 1 });
  call("projects_delete", deletion());
  expect(w.sessions.get("shared").project_ids).toEqual([other.id]);
  expect(() => w.sessions.get(single.id)).toThrow("not found");
  expect(w.history.repository(shared.id).project_links).toEqual([
    { project_id: other.id, path_prefixes: ["shared"], revision: 1 },
  ]);
  expect(w.one("SELECT 1 FROM repositories WHERE id=?", exclusive.id)).toBeNull();
  expect(w.all("PRAGMA foreign_key_check")).toEqual([]);
});

test("stale previews block deletion even when counts match, and failed deletions roll back", () => {
  const { w, call, source, deletion } = setup();
  const task = call<Task>("tasks_create", { project_id: source.id, title: "Original" });
  const old = deletion();
  call("tasks_update", { task_id: task.id, expected_revision: task.revision, title: "Updated" });
  expect(() => call("projects_delete", old)).toThrow("Preview");
  const current = deletion();
  w.db.exec(
    "CREATE TEMP TRIGGER reject_project_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'test abort'); END",
  );
  expect(() => call("projects_delete", current)).toThrow("test abort");
  expect(w.task(task.id).title).toBe("Updated");
  expect(w.graph.entity(task.id).project_id).toBe(source.id);
  expect(w.one("SELECT 1 FROM audit_operations WHERE operation='projects_delete'")).toBeNull();
  w.db.exec("DROP TRIGGER reject_project_delete");
  expect(call("projects_delete", current)).toMatchObject({ deleted: true });
});

test("preview, deletion and replay require the dedicated permission and global access", () => {
  const { call, source, preview, deletion } = setup();
  const allowed: Principal = {
    id: "client",
    kind: "client",
    inlet: "mcp",
    scopes: ["projects:delete"],
    resources: { project_ids: "*", machine_ids: "*", unassigned: true },
  };
  const input = deletion();
  const writer: Principal = { ...allowed, scopes: ["projects:write"] };
  expect(() => preview(writer)).toThrow("projects:delete");
  expect(() => call("projects_delete", input, writer)).toThrow("projects:delete");
  const limited: Principal = {
    ...allowed,
    resources: { project_ids: [source.id], machine_ids: [], unassigned: false },
  };
  expect(() => preview(limited)).toThrow("not granted");
  expect(() => call("projects_delete", input, limited)).toThrow("not granted");
  const result = call("projects_delete", input, allowed);
  expect(call<typeof result>("projects_delete", input, allowed)).toEqual(result);
  expect(() => call("projects_delete", input, limited)).toThrow("not granted");
});
