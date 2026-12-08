import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type Operation,
  operations,
  type Page,
  type Principal,
  type Task,
} from "../shared/contracts.ts";

test("task watchers independently select comments and status, including prerequisite completion and cancellation", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-watch-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const agent = (id: string): Principal => ({
    id,
    kind: "client",
    inlet: "api",
    scopes: ["tasks:read", "artifacts:notify"],
    resources: fixtureResources,
  });
  const call = <T>(op: Operation, args: Record<string, unknown>, session?: string) =>
    w.dispatch(
      op,
      {
        ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}),
        ...(session ? { session_id: session, operator_kind: "agent" } : {}),
        ...args,
      },
      session ? agent(session) : owner,
    ) as Promise<T>;
  try {
    const a = await call<Task>("tasks_create", { title: "Release" }),
      prereq = await call<Task>("tasks_create", { title: "Test" });
    const args = { task_id: a.id };
    await call("tasks_watch", { ...args, comments: false }, "status");
    await call("tasks_watch", { ...args, status: false }, "comments");
    await call("tasks_watch", args, "both");
    await call("tasks_block", {
      ...args,
      expected_revision: a.revision,
      waiting_on: "task",
      waiting_on_task_id: prereq.id,
      body: "Test first",
    });
    await call("tasks_resolve", {
      task_id: prereq.id,
      expected_revision: w.task(prereq.id).revision,
    });
    const cancel = {
      ...args,
      expected_revision: w.task(a.id).revision,
      comment: "Release deferred",
      operation_key: "cancel-release",
    };
    await call("tasks_cancel", cancel);
    await call("tasks_cancel", cancel);
    const updates = async (s: string) =>
      (
        await call<Page<{ id: string; status?: string; comments: { body: string }[] }>>(
          "tasks_updates",
          args,
          s,
        )
      ).items;
    expect((await updates("status")).map((u) => u.status)).toEqual([
      "blocked",
      "open",
      "cancelled",
    ]);
    const combined = await updates("both");
    expect(combined.length).toBe(3);
    expect(combined.at(-1)?.comments[0].body).toBe("Release deferred");
    expect((await updates("comments")).map((u) => u.status)).toEqual([undefined]);
    await call("tasks_ack_update", { ...args, update_id: combined[2].id }, "both");
    expect((await updates("both")).length).toBe(2);
    await call("tasks_unwatch", args, "status");
    await call("tasks_reopen", {
      ...args,
      expected_revision: w.task(a.id).revision,
      reason: "Resumed",
    });
    expect((await updates("status")).length).toBe(3);
    expect((await updates("both")).at(-1)?.status).toBe("open");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("task watchers are not notified of their own session's changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-watch-self-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const agent = (id: string): Principal => ({
    id,
    kind: "client",
    inlet: "api",
    scopes: ["tasks:read", "tasks:write", "artifacts:notify"],
    resources: fixtureResources,
  });
  const call = <T>(op: Operation, args: Record<string, unknown>, session?: string) =>
    w.dispatch(
      op,
      {
        ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}),
        ...(session ? { session_id: session, operator_kind: "agent" } : {}),
        ...args,
      },
      session ? agent(session) : owner,
    ) as Promise<T>;
  try {
    const task = await call<Task>("tasks_create", { title: "Review" }),
      args = { task_id: task.id };
    await call("tasks_watch", args, "self");
    await call("tasks_watch", args, "peer");
    const updates = async (s: string) =>
      (
        await call<Page<{ status?: string; from?: string; comments: { body: string }[] }>>(
          "tasks_updates",
          args,
          s,
        )
      ).items;
    await call("task_comments_add", { ...args, body: "Started" }, "self");
    await call(
      "tasks_cancel",
      { ...args, expected_revision: w.task(task.id).revision, comment: "Deferred" },
      "self",
    );
    expect(await updates("self")).toEqual([]);
    expect((await updates("peer")).map((u) => [u.status, u.comments.map((c) => c.body)])).toEqual([
      [undefined, ["Started"]],
      ["cancelled", ["Deferred"]],
    ]);
    await call("tasks_reopen", {
      ...args,
      expected_revision: w.task(task.id).revision,
      reason: "Resumed",
    });
    expect((await updates("self")).map((u) => ({ from: u.from, status: u.status }))).toEqual([
      { from: "cancelled", status: "open" },
    ]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
