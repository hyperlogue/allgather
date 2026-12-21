import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type AgentSession,
  type Operation,
  operations,
  type Principal,
  type Project,
  type Task,
} from "../shared/contracts.ts";
import type { LiveTopic } from "../shared/live-topics.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const agent: Principal = {
  id: "agent-connection",
  kind: "client",
  resources: fixtureResources,
  scopes: ["tasks:read", "tasks:write"],
  inlet: "mcp",
};
test("each write names the domains and entities it changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allgather-change-topics-")),
    db = openDatabase(join(dir, "db.sqlite")),
    seen: LiveTopic[][] = [],
    w = new Workspace(db, undefined, (...topics) => seen.push(topics), { dataDir: dir });
  const changed = async (name: Operation, input: Record<string, unknown>, principal = owner) => {
    seen.length = 0;
    const result = (await withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      principal,
    )) as { id: string };
    return { result, topics: [...new Set(seen.flat())].sort() };
  };
  try {
    const project = await changed("projects_create", { name: "Work" });
    expect(project.topics).toEqual([
      "activity",
      `doc:${(project.result as Project).readme_doc_id}`,
      "docs",
      "projects",
    ]);
    const projectId = (project.result as Project).id;

    const task = await changed("tasks_create", { project_id: projectId, title: "Plan" });
    const taskId = (task.result as Task).id;
    expect(task.topics).toEqual(["activity", "projects", `task:${taskId}`, "tasks"]);

    const comment = await changed(
      "task_comments_add",
      { task_id: taskId, body: "Started", session_id: "agent-session" },
      agent,
    );
    const session = w.sessions.get("agent-session") as AgentSession;
    expect(comment.topics).toEqual([
      "activity",
      `session:${session.id}`,
      "sessions",
      `task:${taskId}`,
      "tasks",
      `transcript:${session.id}`,
    ]);

    const doc = await changed("docs_create", {
      kind: "html",
      title: "Notes",
      project_id: projectId,
    });
    const publisher = w.sessions.get("fixture-publisher").id;
    expect(doc.topics).toEqual([
      "activity",
      `doc:${doc.result.id}`,
      "docs",
      `session:${publisher}`,
      "sessions",
      `transcript:${publisher}`,
    ]);

    const thread = await changed("doc_threads_add", {
      doc_id: doc.result.id,
      input: { body: "Question", target: { kind: "doc" } },
    });
    expect(thread.topics).toEqual(["activity", `doc:${doc.result.id}`, "docs"]);
    const reply = await changed("doc_comments_add", {
      thread_id: thread.result.id,
      input: { body: "Answer" },
    });
    expect(reply.topics).toEqual(["activity", `doc:${doc.result.id}`, "docs"]);

    const link = await changed("links_add", {
      source_id: taskId,
      target_id: doc.result.id,
      type: "produces",
    });
    expect(link.topics).toEqual([
      "activity",
      `doc:${doc.result.id}`,
      "docs",
      "sessions",
      `task:${taskId}`,
      "tasks",
    ]);

    const role = await changed("roles_create", { name: "Reviewer", description: "" });
    expect(role.topics).toEqual(["activity", "roles"]);

    seen.length = 0;
    w.execute("tasks_get", { task_id: taskId }, owner);
    expect(seen).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
