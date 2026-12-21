import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type AgentSession,
  type Operation,
  operations,
  type Page,
  type Principal,
  type Project,
  type Repository,
  type Task,
} from "../shared/contracts.ts";
import type { Doc } from "../shared/docs.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function temporaryDirectory() {
  const path = mkdtempSync(join(tmpdir(), "allgather-project-archive-"));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function setup() {
  const dataDir = temporaryDirectory();
  const db = openDatabase(":memory:");
  cleanup.push(() => db.close());
  const workspace = new Workspace(db, undefined, undefined, { dataDir });
  const call = <T = unknown>(name: Operation, input: Record<string, unknown> = {}) =>
    workspace.dispatch(
      name,
      { ...(operations[name].write && { operation_key: randomUUID() }), ...input },
      owner,
    ) as Promise<T>;
  return { call, workspace };
}

const revision = (project: Project) => ({
  project_id: project.id,
  expected_revision: project.revision,
});
const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

test("archive hides exclusive work from default lists while direct reads and shared work remain available", async () => {
  const { call } = setup();
  const project = await call<Project>("projects_create", { name: "Example" });
  const other = await call<Project>("projects_create", { name: "Other" });
  const fallback = (await call<Project[]>("projects_list")).find((p) => p.is_fallback);
  const readme = (p?: Project) => {
    if (!p?.readme_doc_id) throw new Error("Missing project README");
    return p.readme_doc_id;
  };
  const scope = { project_id: project.id };
  const task = await call<Task>("tasks_create", { ...scope, title: "Task" });
  const page = await call<Doc>("docs_create", { ...scope, kind: "page", tags: ["Plans"] });
  const unassigned = await call<Doc>("docs_create", { kind: "page", tags: ["Plans"] });
  const session = await call<AgentSession>("sessions_declare", {
    ...scope,
    target_session_id: "one",
  });
  const shared = await call<AgentSession>("sessions_declare", {
    ...scope,
    target_session_id: "both",
  });
  await call("sessions_declare", { project_id: other.id, target_session_id: "both" });
  const repo = (name: string) =>
    call<Repository>("repositories_create", {
      ...scope,
      name,
      upstream_url: `https://example.invalid/${name}.git`,
      sync_enabled: false,
    });
  const singleRepo = await repo("exclusive");
  const sharedRepo = await repo("common");
  await call("repositories_attach", { repository_id: sharedRepo.id, project_id: other.id });
  const work = async (filter = {}) => ({
    tasks: ids((await call<Page<Task>>("tasks_search", filter)).items),
    docs: ids((await call<Page<Doc>>("docs_list", filter)).items),
    tags: await call("docs_tags", filter),
    sessions: ids((await call<Page<AgentSession>>("sessions_search", filter)).items),
    repositories: ids(await call<Repository[]>("repositories_list", filter)),
  });
  const all = await work();
  expect(all).toEqual({
    tasks: [task.id],
    docs: [page.id, unassigned.id, readme(fallback), readme(project), readme(other)].sort(),
    tags: [{ name: "Plans", count: 2 }],
    sessions: ids([session, shared]),
    repositories: ids([singleRepo, sharedRepo]),
  });
  const archived = await call<Project>("projects_archive", revision(project));
  expect(ids(await call<Project[]>("projects_list"))).not.toContain(project.id);
  expect(ids(await call<Project[]>("projects_list", { state: "archived" }))).toEqual([project.id]);
  expect(ids(await call<Project[]>("projects_list", { state: "all" }))).toContain(project.id);
  expect(await work()).toEqual({
    tasks: [],
    docs: [unassigned.id, readme(fallback), readme(other)].sort(),
    tags: [{ name: "Plans", count: 1 }],
    sessions: [shared.id],
    repositories: [sharedRepo.id],
  });
  expect(await work(scope)).toEqual({
    ...all,
    docs: [page.id, readme(project)].sort(),
    tags: [{ name: "Plans", count: 1 }],
  });
  expect(await call("projects_get", scope)).toMatchObject({
    id: project.id,
    archived_at: archived.archived_at,
  });
  expect(await call("tasks_get", { task_id: task.id })).toMatchObject({
    id: task.id,
    project_id: project.id,
  });
  expect(await call("docs_get", { doc_id: page.id })).toMatchObject({
    id: page.id,
    projectId: project.id,
  });
  expect(await call("sessions_get", { target_session_id: session.id })).toMatchObject({
    id: session.id,
  });
  await call("projects_restore", revision(archived));
  expect(ids(await call<Project[]>("projects_list"))).toContain(project.id);
  expect(await call<Project[]>("projects_list", { state: "archived" })).toEqual([]);
  expect(await work()).toEqual(all);
});

test("archive and restore guard revisions, preserve retries and protect the fallback", async () => {
  const { call, workspace } = setup();
  const fallback = workspace.fallbackProject();
  await expect(call("projects_archive", revision(fallback))).rejects.toThrow("fallback");
  await expect(
    call("projects_delete", {
      ...revision(fallback),
      confirm_slug: fallback.slug,
      preview_token: "unused",
    }),
  ).rejects.toThrow("fallback");
  const project = await call<Project>("projects_create", { name: "Example" });
  const archive = { ...revision(project), operation_key: "archive" };
  const archived = await call<Project>("projects_archive", archive);
  expect(archived.archived_at).toBeString();
  expect(archived.revision).toBe(project.revision + 1);
  await expect(call("projects_restore", revision(project))).rejects.toThrow("revision");
  await expect(
    call("projects_update", { ...revision(archived), is_fallback: true }),
  ).rejects.toThrow("archived");
  const restore = { ...revision(archived), operation_key: "restore" };
  const restored = await call<Project>("projects_restore", restore);
  expect(restored).toMatchObject({
    id: project.id,
    archived_at: null,
    revision: archived.revision + 1,
  });
  expect(await call<Project>("projects_archive", archive)).toEqual(archived);
  expect(await call<Project>("projects_restore", restore)).toEqual(restored);
  expect(workspace.project(project.id)).toMatchObject({
    archived_at: null,
    revision: restored.revision,
  });
  expect(workspace.fallbackProject()).toEqual(fallback);
});

test("archived projects reject new work including inferred tasks and documents", async () => {
  const { call } = setup();
  const project = await call<Project>("projects_create", { name: "Example" });
  const scope = { project_id: project.id };
  const task = await call<Task>("tasks_create", { ...scope, title: "Existing" });
  const page = { ...scope, kind: "page", operation_key: "page" };
  const original = await call<Doc>("docs_create", page);
  await call("projects_archive", revision(project));
  expect(await call<Doc>("docs_create", page)).toEqual(original);
  await expect(call("tasks_create", { ...scope, title: "New task" })).rejects.toThrow("archived");
  await expect(call("tasks_create", { parent_id: task.id, title: "Child" })).rejects.toThrow(
    "archived",
  );
  await expect(call("docs_create", { ...scope, kind: "page" })).rejects.toThrow("archived");
  await expect(call("docs_create", { task_id: task.id, kind: "page" })).rejects.toThrow("archived");
  await expect(call("sessions_declare", { ...scope, target_session_id: "new" })).rejects.toThrow(
    "archived",
  );
  await expect(
    call("repositories_create", {
      ...scope,
      name: "new",
      upstream_url: "https://example.invalid/new.git",
      sync_enabled: false,
    }),
  ).rejects.toThrow("archived");
});

test("version 66 projects migrate as active and keep their work and fallback", () => {
  const path = join(temporaryDirectory(), "workspace.sqlite");
  const db = openDatabase(path);
  const before = new Workspace(db);
  const fallback = before.fallbackProject();
  const project = before.execute(
    "projects_create",
    { name: "Existing", operation_key: "existing-project" },
    owner,
  ) as Project;
  const task = before.execute(
    "tasks_create",
    { project_id: project.id, title: "Existing", operation_key: "existing-task" },
    owner,
  ) as Task;
  const previousProject = before.project(project.id);
  const previousTask = before.task(task.id);
  db.close();
  const legacy = openDatabase(path);
  try {
    legacy.exec(`DROP TRIGGER preserve_task_sequence;
      DROP TABLE retired_task_sequences;
      ALTER TABLE projects DROP COLUMN archived_at;
      PRAGMA user_version=66;`);
  } finally {
    legacy.close();
  }
  const upgraded = openDatabase(path);
  cleanup.push(() => upgraded.close());
  expect(() =>
    upgraded.exec("UPDATE projects SET archived_at=CURRENT_TIMESTAMP WHERE is_fallback=1"),
  ).toThrow("CHECK");
  const after = new Workspace(upgraded);
  expect(after.one<{ user_version: number }>("PRAGMA user_version")).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(after.fallbackProject()).toEqual(fallback);
  expect(after.project(project.id)).toEqual(previousProject);
  expect(after.task(task.id)).toEqual(previousTask);
  expect(after.all("PRAGMA foreign_key_check")).toEqual([]);
});
