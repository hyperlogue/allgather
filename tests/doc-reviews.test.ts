import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal, type Task } from "../shared/contracts.ts";
import type { DocDetail, DocReview } from "../shared/docs.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const client: Principal = {
  id: "client",
  kind: "client",
  scopes: ["admin"],
  resources: fixtureResources,
};
const assignee = { kind: "owner", id: "owner" } as const;
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "doc-reviews-"));
  const db = openDatabase(":memory:");
  cleanup.push(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const w = new Workspace(db, undefined, undefined, { dataDir });
  const call = <T = { id: string }>(name: Operation, input: Record<string, unknown>, p = owner) =>
    w.dispatch(
      name,
      { ...(operations[name].write && { operation_key: crypto.randomUUID() }), ...input },
      p,
    ) as Promise<T>;
  const { id: project_id } = await call("projects_create", { name: "Design" });
  const { id: doc_id } = await call("docs_create", { kind: "page", project_id });
  await call("docs_snapshot", { doc_id, expected_revision: 0 });
  const versionId = `${doc_id}@1`;
  const review = (fields: Record<string, unknown> = {}) =>
    call<Task>("tasks_create", {
      title: "Review design",
      review_version_id: versionId,
      assignee,
      ...fields,
    });
  const get = (p = owner) => call<DocDetail>("docs_get", { doc_id }, p);
  return { call, doc_id, project_id, versionId, review, get };
}

const change = (t: Task) => ({ task_id: t.id, expected_revision: t.revision });

test("only an explicit owner approval of the linked version counts for the current resolution", async () => {
  const { call, doc_id, versionId, review, get } = await setup();
  const task = await review();
  const input = {
    ...change(task),
    approve_version_id: versionId,
    comment: `Approved v1 of ${doc_id}.`,
  };
  await expect(call("tasks_resolve", input, client)).rejects.toThrow("Only the owner");
  await expect(
    call("tasks_resolve", { ...input, approve_version_id: `${doc_id}@2` }),
  ).rejects.toThrow("matching owner review");
  const link = { taskId: task.id, versionId };
  expect((await get()).ownerReviews).toEqual([link]);
  expect((await get()).reviews).toEqual([{ ...link, assignee, status: "open" }]);
  const approved = await call<Task>("tasks_resolve", input);
  expect((await get()).ownerReviews).toEqual([]);
  expect((await get()).reviews).toEqual([{ ...link, assignee, status: "approved" }]);
  const reopened = await call<Task>("tasks_reopen", { ...change(approved), reason: "Recheck" });
  expect((await get()).reviews).toEqual([{ ...link, assignee, status: "open" }]);
  await call("tasks_resolve", {
    ...change(reopened),
    comment: input.comment,
    labels: ["review", "approved"],
  });
  await call("tasks_cancel", { ...change(await review()), comment: input.comment });
  expect((await get()).reviews).toEqual([]);
});

test("document reviews respect task, role and session access and reject approval for other assignees", async () => {
  const { call, project_id, versionId, review, get } = await setup();
  const session = await call("sessions_declare", {
    target_session_id: "reviewer",
    label: "Reader",
  });
  const role = await call("roles_create", { name: "Editor" });
  const agent = await review({ assignee: { kind: "session", id: "reviewer" } });
  const editor = await review({ assignee: { kind: "role", id: role.id } });
  const other = await call("projects_create", { name: "Restricted" });
  const hidden = await review({ project_id: other.id });
  const sessionReview: DocReview = {
    taskId: agent.id,
    versionId,
    assignee: { kind: "session", id: session.id },
    status: "open",
    label: "Reader",
  };
  const roleReview: DocReview = {
    taskId: editor.id,
    versionId,
    assignee: { kind: "role", id: role.id },
    status: "open",
    label: "Editor",
  };
  expect((await get()).reviews).toContainEqual(sessionReview);
  expect((await get()).reviews).toContainEqual(roleReview);
  expect((await get()).ownerReviews).toEqual([{ taskId: hidden.id, versionId }]);
  const restricted = {
    ...client,
    resources: { ...fixtureResources, project_ids: [project_id], unassigned: false },
  };
  expect((await get(restricted)).reviews).toEqual([sessionReview]);
  expect((await get({ ...restricted, scopes: ["docs:read", "tasks:read"] })).reviews).toEqual([]);
  expect((await get({ ...client, scopes: ["docs:read"] })).reviews).toEqual([]);
  await expect(
    call("tasks_resolve", { ...change(agent), approve_version_id: versionId }),
  ).rejects.toThrow("matching owner review");
  const unlabelled = await call<Task>("tasks_update", { ...change(hidden), labels: [] });
  await expect(
    call("tasks_resolve", { ...change(unlabelled), approve_version_id: versionId }),
  ).rejects.toThrow("matching owner review");
});
