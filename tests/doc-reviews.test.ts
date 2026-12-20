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

async function setup(snapshot = true) {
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
  if (snapshot) await call("docs_snapshot", { doc_id, expected_revision: 0 });
  const versionId = `${doc_id}@1`;
  const review = (fields: Record<string, unknown> = {}) =>
    call<Task>("tasks_create", {
      title: "Review design",
      review_doc_id: doc_id,
      assignee,
      ...fields,
    });
  const get = (p = owner) => call<DocDetail>("docs_get", { doc_id }, p);
  return { w, call, doc_id, project_id, versionId, review, get };
}

const change = (t: Task) => ({ task_id: t.id, expected_revision: t.revision });

test("a live Page review and approval follow the document across snapshots", async () => {
  const { w, call, project_id, doc_id, review, get } = await setup(false);
  const task = await review();
  const link = { taskId: task.id, docId: doc_id };
  expect(task.project_id).toBe(project_id);
  expect(w.graph.relations(task.id)).toEqual([
    expect.objectContaining({ type: "references", target_id: doc_id }),
  ]);
  expect((await get()).ownerReviews).toEqual([link]);
  await call("docs_snapshot", { doc_id, expected_revision: 0 });
  expect((await get()).ownerReviews).toEqual([link]);
  await call("tasks_resolve", { ...change(task), approve_doc_id: doc_id });
  await call("docs_page_edit", {
    doc_id,
    expected_revision: 0,
    edits: [{ op: "insert", after: null, block: { type: "paragraph", content: "Revised" } }],
  });
  await call("docs_snapshot", { doc_id, expected_revision: 1 });
  const detail = await get();
  expect(detail.versions).toHaveLength(2);
  expect(detail.reviews).toEqual([{ ...link, assignee, status: "approved" }]);
  expect((await review({ reuse_open_review: true })).id).not.toBe(task.id);
});

test("legacy requests normalize to the document and existing version links count once", async () => {
  const { w, call, doc_id, versionId, review, get } = await setup();
  await expect(review({ review_doc_id: versionId })).rejects.toThrow("Choose a document");
  await expect(review({ review_version_id: versionId })).rejects.toThrow("Choose one");
  const task = await review({ review_doc_id: undefined, review_version_id: versionId });
  const [relation] = w.graph.relations(task.id);
  expect(relation.target_id).toBe(doc_id);
  await call("links_add", { type: "references", source_id: task.id, target_id: versionId });
  const link = { taskId: task.id, docId: doc_id };
  expect((await get()).ownerReviews).toEqual([link]);
  expect((await get()).openWork?.map((r) => r.id)).toEqual([task.id]);
  await call("links_remove", { relation_id: relation.id, reason: "Simulate a legacy review" });
  expect((await review({ reuse_open_review: true })).id).toBe(task.id);
  const resolved = await call<Task>("tasks_resolve", {
    ...change(task),
    approve_version_id: versionId,
  });
  const approved: DocReview[] = [{ ...link, assignee, status: "approved" }];
  expect((await get()).reviews).toEqual(approved);
  const reopened = await call<Task>("tasks_reopen", { ...change(resolved), reason: "Recheck" });
  await call("tasks_resolve", { ...change(reopened), approve_doc_id: doc_id });
  expect((await get()).reviews).toEqual(approved);
});

test("reusing an owner review preserves watchers and appends changed instructions once", async () => {
  const { w, call, doc_id, review } = await setup();
  const task = await review({ body: "Check wording" });
  const request = (session_id: string, body: string, operation_key: string) =>
    call<Task>(
      "tasks_create",
      {
        operation_key,
        session_id,
        operator_kind: "agent",
        body,
        title: "Review design",
        review_doc_id: doc_id,
        reuse_open_review: true,
        assignee,
      },
      client,
    );
  expect((await request("one", task.body, "first")).id).toBe(task.id);
  expect((await request("one", "", "second")).id).toBe(task.id);
  for (let i = 0; i < 2; i++) {
    expect((await request("two", "Check examples", "third")).id).toBe(task.id);
  }
  expect(w.all("SELECT body FROM task_comments WHERE task_id=?", task.id)).toEqual([
    { body: "Check examples" },
  ]);
  expect(w.all("SELECT id FROM worker_registrations WHERE doc_id=?", task.id)).toHaveLength(2);
  expect(w.all("SELECT session_id FROM task_watch_updates WHERE task_id=?", task.id)).toEqual([
    { session_id: w.sessions.resolve("one") },
  ]);
  expect((await review()).id).not.toBe(task.id);
  await call("docs_trash", { doc_id });
  await expect(review({ reuse_open_review: true })).rejects.toThrow("Recover");
  await expect(call("tasks_resolve", { ...change(task), approve_doc_id: doc_id })).rejects.toThrow(
    "matching owner review",
  );
});

test("only an explicit owner approval of the linked document counts for the current resolution", async () => {
  const { call, doc_id, versionId, review, get } = await setup();
  const task = await review();
  const input = {
    ...change(task),
    approve_doc_id: doc_id,
    comment: `Approved ${doc_id}.`,
  };
  await expect(call("tasks_resolve", input, client)).rejects.toThrow("Only the owner");
  await expect(call("tasks_resolve", { ...input, approve_doc_id: versionId })).rejects.toThrow(
    "matching owner review",
  );
  const link = { taskId: task.id, docId: doc_id };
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
  const { call, project_id, doc_id, review, get } = await setup();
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
    docId: doc_id,
    assignee: { kind: "session", id: session.id },
    status: "open",
    label: "Reader",
  };
  const roleReview: DocReview = {
    taskId: editor.id,
    docId: doc_id,
    assignee: { kind: "role", id: role.id },
    status: "open",
    label: "Editor",
  };
  expect((await get()).reviews).toContainEqual(sessionReview);
  expect((await get()).reviews).toContainEqual(roleReview);
  expect((await get()).ownerReviews).toEqual([{ taskId: hidden.id, docId: doc_id }]);
  const restricted = {
    ...client,
    resources: { ...fixtureResources, project_ids: [project_id], unassigned: false },
  };
  expect((await get(restricted)).reviews).toEqual([sessionReview]);
  expect((await get({ ...restricted, scopes: ["docs:read", "tasks:read"] })).reviews).toEqual([]);
  expect((await get({ ...client, scopes: ["docs:read"] })).reviews).toEqual([]);
  const request = { title: "Review", review_doc_id: doc_id, assignee, reuse_open_review: true };
  const replay = { ...request, operation_key: "restricted-review" };
  expect((await call("tasks_create", replay, client)).id).toBe(hidden.id);
  await expect(call("tasks_create", replay, restricted)).rejects.toThrow("not granted");
  await expect(
    call("tasks_create", request, { ...client, scopes: ["tasks:write", "docs:read"] }),
  ).rejects.toThrow("task read access");
  const visible = await call<Task>("tasks_create", request, restricted);
  expect(visible.project_id).toBe(project_id);
  expect((await get(restricted)).ownerReviews).toEqual([{ taskId: visible.id, docId: doc_id }]);
  await expect(call("tasks_resolve", { ...change(agent), approve_doc_id: doc_id })).rejects.toThrow(
    "matching owner review",
  );
  const unlabelled = await call<Task>("tasks_update", { ...change(hidden), labels: [] });
  await expect(
    call("tasks_resolve", { ...change(unlabelled), approve_doc_id: doc_id }),
  ).rejects.toThrow("matching owner review");
});
