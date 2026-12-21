import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { sessionIdFor } from "../server/session-identity.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type Operation,
  operations,
  type Principal,
  type Project,
  type Task,
} from "../shared/contracts.ts";
import type { Doc, DocComment, DocThread, DocVersion } from "../shared/docs.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";
import { blueIcon, redIcon } from "./fixtures/project-icons.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] },
  agent: Principal = {
    id: "agent-connection",
    kind: "client",
    resources: fixtureResources,
    inlet: "mcp",
    scopes: ["docs:read", "docs:contribute", "docs:publish"],
  };
test("multiple agents publish shared docs and reply across human and agent threads", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-agents-")),
    db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root });
  const first: Principal = { ...agent, id: "first-agent" },
    second: Principal = { ...agent, id: "second-agent" };
  const call = <T>(name: Operation, input: Record<string, unknown>, principal = owner) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      principal,
    ) as Promise<T>;
  const content = (body: string) => ({
    kind: "html",
    files: [
      { path: "index.html", mediaType: "text/html", base64: Buffer.from(body).toString("base64") },
    ],
  });
  try {
    const doc = await call<Doc>(
      "docs_create",
      { kind: "html", title: "Shared review", session_id: "first-run" },
      first,
    );
    expect(doc.id).toMatch(/^doc_[A-Za-z0-9]{22}$/);
    const version = await call<DocVersion>(
      "docs_publish",
      {
        doc_id: doc.id,
        expected_seq: 0,
        content: content("<h1>First draft</h1>"),
        session_id: "first-run",
        listen: false,
      },
      first,
    );
    const firstId = sessionIdFor("first-run");
    const secondId = sessionIdFor("second-run");
    expect(version.publishedBy).toMatchObject({ role: "agent", sessionId: firstId });
    await expect(
      call(
        "docs_publish",
        {
          doc_id: doc.id,
          expected_seq: 0,
          content: content("<h1>Stale draft</h1>"),
          session_id: "second-run",
          listen: false,
        },
        second,
      ),
    ).rejects.toThrow("Publication conflict");
    const updated = await call<DocVersion>(
      "docs_publish",
      {
        doc_id: doc.id,
        expected_seq: 1,
        content: content("<h1>Shared draft</h1>"),
        session_id: "second-run",
        listen: false,
      },
      second,
    );
    expect(updated).toMatchObject({
      seq: 2,
      publishedBy: { role: "agent", sessionId: secondId },
    });
    const humanThread = await call<DocThread>("doc_threads_add", {
      doc_id: doc.id,
      input: { body: "Please review", target: { kind: "doc" } },
    });
    await call(
      "doc_threads_claim",
      { thread_ids: [humanThread.id], session_id: "first-run" },
      first,
    );
    const secondReply = await call<DocComment>(
      "doc_comments_add",
      {
        thread_id: humanThread.id,
        session_id: "second-run",
        input: { body: "Second agent can join this discussion" },
      },
      second,
    );
    expect(w.docs!.conversations.get(humanThread.id).claim?.sessionId).toBe(firstId);
    const firstReply = await call<DocComment>(
      "doc_comments_add",
      {
        thread_id: humanThread.id,
        session_id: "first-run",
        input: { body: "Reply to the other agent" },
      },
      first,
    );
    expect(firstReply.author).toMatchObject({ role: "agent", sessionId: firstId });
    expect(secondReply.author).toMatchObject({ role: "agent", sessionId: secondId });
    for (const [principal, session] of [
      [first, "first-run"],
      [second, "second-run"],
    ] as const) {
      const thread = await call<DocThread>(
        "doc_threads_add",
        {
          doc_id: doc.id,
          session_id: session,
          input: { body: `${session} starts a thread`, target: { kind: "doc" } },
        },
        principal,
      );
      const other = session === "first-run" ? second : first;
      const reply = await call<DocComment>(
        "doc_comments_add",
        {
          thread_id: thread.id,
          session_id: session === "first-run" ? "second-run" : "first-run",
          input: { body: "Reply to an agent thread" },
        },
        other,
      );
      expect(reply.author).not.toEqual(thread.comments[0].author);
    }
    await expect(
      call(
        "doc_comments_edit",
        {
          comment_id: firstReply.id,
          session_id: "second-run",
          input: { body: "Overwrite another agent" },
        },
        second,
      ),
    ).rejects.toThrow("only their own");
    const ownEdit = await call<DocComment>(
      "doc_comments_edit",
      { comment_id: firstReply.id, session_id: "first-run", input: { body: "Clarified my reply" } },
      first,
    );
    expect(ownEdit.body).toBe("Clarified my reply");
    expect(w.docs!.conversations.get(humanThread.id).comments).toHaveLength(3);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("a managing agent can resolve a sent owner follow-up with a text reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-managed-review-"));
  const db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root });
  const manager: Principal = { ...agent, scopes: ["docs:contribute", "docs:manage"] };
  const call = <T>(name: Operation, input: Record<string, unknown>, principal = owner) =>
    w.dispatch(name, { operation_key: randomUUID(), ...input }, principal) as Promise<T>;
  try {
    const { id: doc_id } = await call<Doc>("docs_create", { kind: "page" });
    const session_id = "reviewer";
    const { id: thread_id } = await call<DocThread>(
      "doc_threads_add",
      {
        doc_id,
        session_id,
        input: { body: "Which heading?", target: { kind: "doc" } },
      },
      manager,
    );
    const input = { body: "Updated the first heading.", resolve: true };
    const request = { thread_id, session_id, input };
    const docs = w.docs;
    if (!docs) throw new Error("Document storage unavailable");
    const { conversations } = docs;
    const send = async () => {
      const recipient: Principal = { ...agent, scopes: ["docs:read", "docs:notify"] };
      const session_id = "other";
      w.access.run(recipient, (p) => docs.watches.open(doc_id, p, { session_id }, 5000));
      const { batch_id } = await call<{ batch_id: string }>("docs_submit", {
        doc_id,
        recipients: [session_id],
      });
      await w.dispatch("docs_batch_fetch", { doc_id, batch_id, session_id }, recipient);
      await call("docs_batch_ack", { doc_id, batch_id, session_id }, recipient);
    };
    await call("sessions_declare", { target_session_id: "other" });
    await expect(call("doc_comments_add", request, manager)).rejects.toThrow("reply to the owner");
    await call("doc_comments_add", { thread_id, input: { body: "The first" } });
    await expect(call("doc_comments_add", request, manager)).rejects.toThrow("unsent feedback");
    await send();
    await expect(call("doc_comments_add", request, owner)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call("doc_comments_add", request, agent)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call("doc_comments_add", { ...request, input: { ...input, resolve: "true" } }, manager),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      call("doc_comments_add", { ...request, input: { ...input, body: "   " } }, manager),
    ).rejects.toThrow("text");
    await call("doc_threads_claim", { session_id: "other", thread_ids: [thread_id] }, agent);
    await expect(call("doc_comments_add", request, manager)).rejects.toThrow("another agent");
    const thread = conversations.get(thread_id);
    expect(thread.status).toBe("open");
    expect(thread.comments).toHaveLength(2);
    expect(thread.claim?.sessionId).toBe(sessionIdFor("other"));
    await call("doc_threads_release", { session_id: "other", thread_ids: [thread_id] }, agent);
    await call("doc_comments_add", request, manager);
    expect(conversations.get(thread_id)).toMatchObject({ status: "resolved", statusUnsent: false });
    await call("doc_threads_edit", { thread_id, input: { status: "open" } });
    await expect(call("doc_comments_add", request, manager)).rejects.toThrow("unsent feedback");
    await send();
    await expect(call("doc_comments_add", request, manager)).rejects.toThrow("reply to the owner");
  } finally {
    w.docs?.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("r3 publication, native review targets, claims, guarded fixes, trash history, and shared blob GC", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-")),
    db = openDatabase(":memory:");
  let now = new Date("2026-01-01T00:00:00Z");
  const w = new Workspace(db, () => now, undefined, { dataDir: root });
  const call = async <T>(name: Operation, input: Record<string, unknown> = {}, principal = owner) =>
    (await withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      principal,
    )) as T;
  try {
    const project = await call<Project>("projects_create", { name: "Example" }),
      task = await call<Task>("tasks_create", { project_id: project.id, title: "Design" }),
      doc = await call<Doc>("docs_create", {
        kind: "html",
        title: "Plan",
        project_id: project.id,
        task_id: task.id,
      });
    const html = '<h1 id="title">First draft</h1>',
      file = (data: string) => ({
        path: "index.html",
        mediaType: "text/html",
        base64: Buffer.from(data).toString("base64"),
      }),
      input = {
        doc_id: doc.id,
        expected_seq: 0,
        content: { kind: "html", files: [file(html)] },
        task_id: task.id,
        operation_key: "publication-1",
      };
    const version = await call<DocVersion>("docs_publish", input);
    expect(version.seq).toBe(1);
    expect(await call<DocVersion>("docs_publish", input)).toEqual(version);
    expect(w.task(task.id).status).toBe("open");
    expect(w.graph.relations(task.id).some((r) => r.source_id === `${doc.id}@1`)).toBe(true);
    const thread = await call<DocThread>("doc_threads_add", {
      doc_id: doc.id,
      input: {
        body: "Make the heading clear",
        target: {
          kind: "rendered",
          versionSeq: 1,
          path: "index.html",
          locator: { selector: "#title", quote: "First draft" },
        },
      },
    });
    await call("doc_threads_claim", { thread_ids: [thread.id], session_id: "review-run" }, agent);
    expect(w.docs!.store.get(doc.id).working).toBe(true);
    await expect(
      call("doc_threads_claim", { thread_ids: [thread.id], session_id: "other-run" }, agent),
    ).rejects.toThrow("another agent");
    const second = await call<DocVersion>("docs_publish", {
      doc_id: doc.id,
      expected_seq: 1,
      content: { kind: "html", files: [file('<h1 id="title">Clear plan</h1>')] },
    });
    expect(second.seq).toBe(2);
    await call(
      "doc_comments_add",
      {
        thread_id: thread.id,
        session_id: "review-run",
        input: {
          body: "Updated",
          target: {
            kind: "rendered",
            versionSeq: 2,
            path: "index.html",
            locator: { selector: "#title", label: "Heading" },
          },
          reanchor: { expectedSeq: 2, expectedAnchorRevision: 0 },
        },
      },
      agent,
    );
    const updated = w.docs!.conversations.get(thread.id);
    expect(updated.anchor?.target).toMatchObject({ versionSeq: 2 });
    expect(w.docs!.conversations.list(doc.id)).toContainEqual(updated);
    expect(updated.target).toMatchObject({ versionSeq: 1 });
    expect(updated.claim).toBeNull();
    await expect(
      call(
        "doc_threads_edit",
        {
          thread_id: thread.id,
          session_id: "review-run",
          operator_kind: "user",
          input: { status: "resolved" },
        },
        agent,
      ),
    ).rejects.toThrow("owner");
    const snapshot = w.docs!.conversations.snapshot(doc.id);
    await call("doc_threads_edit", {
      thread_id: thread.id,
      input: { body: "One more detail" },
    });
    expect(() => w.docs!.conversations.acknowledge(doc.id, snapshot.acknowledgment)).toThrow(
      "changed",
    );
    await call("doc_threads_edit", { thread_id: thread.id, input: { status: "resolved" } });
    const trashed = await call<{ event: { comment: { id: string } } }>("docs_trash", {
      doc_id: doc.id,
      comment: "Approved design",
    });
    expect(w.docs!.store.get(doc.id).state).toBe("trashed");
    await expect(
      call(
        "doc_comments_add",
        { thread_id: thread.id, session_id: "review-run", input: { body: "Too late" } },
        agent,
      ),
    ).rejects.toThrow("trashed");
    await call("docs_restore", { doc_id: doc.id });
    await call("doc_comments_edit", {
      comment_id: trashed.event.comment.id,
      input: { body: "Approved with the recorded correction" },
    });
    expect(w.docs!.lifecycle.events(doc.id)).toHaveLength(2);
    await call("sessions_declare", { target_session_id: "trash-session" });
    const asset = await call<{ blob_hash: string }>("session_assets_add", {
      target_session_id: "trash-session",
      media_type: "text/html",
      data: Buffer.from(html).toString("base64"),
      name: "snapshot.html",
    });
    await call("docs_trash", { doc_id: doc.id });
    now = new Date("2026-03-01T00:00:00Z");
    const gc = await call<{ deletedIds: string[] }>("docs_gc", { input: { ttlDays: 30 } });
    expect(gc.deletedIds).toEqual([doc.id]);
    expect((await w.blobs!.read(asset.blob_hash)).toString()).toBe(html);
    expect(w.graph.relations(task.id).length).toBeGreaterThan(0);
    const context = await call<{
      neighbors: { id: string; deleted_at: string | null; label: string | null; value: unknown }[];
    }>("links_context", { entity_id: task.id });
    expect(context.neighbors.find((e) => e.id === `${doc.id}@1`)).toMatchObject({
      value: null,
    });
    expect(
      context.neighbors.filter((e) => e.id.startsWith(doc.id)).every((e) => !!e.deleted_at),
    ).toBe(true);
    expect(() => w.graph.ensure(doc.id, "doc")).toThrow("deleted");
    expect(() => db.query("UPDATE entities SET deleted_at=NULL WHERE id=?").run(doc.id)).toThrow();
    expect(w.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const usage = w.docs!.usage.stat();
    expect(usage.docs.total).toBe(2);
    expect(w.docs?.store.list().every((doc) => doc.isProjectReadme)).toBe(true);
    expect(w.all("SELECT * FROM doc_activity").length).toBeGreaterThan(0);
    expect(
      w.one<{ n: number }>(
        "SELECT COUNT(*) n FROM audit_operations WHERE operation='docs_publish'",
      )!.n,
    ).toBe(2);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("parallel doc preparation keeps each audit/receipt atomic and rolls back failed evidence links", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-commit-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const call = <T>(name: Operation, input: Record<string, unknown>, principal = owner) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      principal,
    ) as Promise<T>;
  const content = (text: string) => ({
    kind: "html",
    files: [
      { path: "index.html", mediaType: "text/html", base64: Buffer.from(text).toString("base64") },
    ],
  });
  try {
    const a = await call<Doc>("docs_create", { kind: "html", title: "A" }),
      b = await call<Doc>("docs_create", { kind: "html", title: "B" });
    const inputs = [a, b].map((doc, i) => ({
      doc_id: doc.id,
      expected_seq: 0,
      content: content(`<h1>${i}</h1>`),
      session_id: `publisher-${i}`,
      operation_key: `parallel-${i}`,
    }));
    const results = await Promise.all(
      inputs.map((input) => call<DocVersion>("docs_publish", input, agent)),
    );
    expect(results.map((r) => r.seq)).toEqual([1, 1]);
    for (let i = 0; i < inputs.length; i++) {
      expect(await call<DocVersion>("docs_publish", inputs[i], agent)).toEqual(results[i]);
      const audit = w.one<{ id: string; session_id: string }>(
        "SELECT id,session_id FROM audit_operations WHERE operation_key=?",
        `parallel-${i}`,
      )!;
      expect(audit.session_id).toBe(sessionIdFor(`publisher-${i}`));
      expect(
        w.all(
          "SELECT entity_type,entity_id,change_kind,json_extract(after_value,'$.file_count') file_count FROM audit_events WHERE operation_id=? AND entity_type LIKE 'doc_version%'",
          audit.id,
        ),
      ).toEqual([
        {
          entity_type: "doc_versions",
          entity_id: `${inputs[i].doc_id}@1`,
          change_kind: "publish",
          file_count: 1,
        },
      ]);
    }
    const failed = {
      doc_id: a.id,
      expected_seq: 1,
      content: content("<h1>Uncommitted</h1>"),
      task_id: "missing-task",
      operation_key: "failed-evidence",
    };
    await expect(call("docs_publish", failed)).rejects.toMatchObject({
      code: "resource_not_granted",
    });
    expect(w.docs!.store.versions(a.id)).toHaveLength(1);
    expect(w.docs!.store.get(a.id).nextSeq).toBe(2);
    expect(w.one("SELECT id FROM entities WHERE id=?", `${a.id}@2`)).toBeNull();
    expect(
      w.one("SELECT id FROM audit_operations WHERE operation_key='failed-evidence'"),
    ).toBeNull();
    expect(w.one("SELECT key FROM operations WHERE key='failed-evidence'")).toBeNull();
    const published = await call<DocVersion>("docs_publish", {
      ...failed,
      task_id: undefined,
    });
    expect(published.seq).toBe(2);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
test("doc lists and search accept several projects", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-projects-")),
    db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root });
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  try {
    const projects = await Promise.all(
      ["One", "Two", "Three"].map((name) => call<Project>("projects_create", { name })),
    );
    for (const p of projects)
      await call("docs_create", { kind: "html", title: `Review ${p.name}`, project_id: p.id });
    const project_ids = [projects[0].id, projects[2].id];
    const listed = await call<{ items: Doc[] }>("docs_list", { project_ids });
    expect(
      listed.items
        .filter((doc) => doc.isProjectReadme)
        .map((doc) => doc.id)
        .sort(),
    ).toEqual([projects[0].readme_doc_id, projects[2].readme_doc_id].map(String).sort());
    expect(
      listed.items
        .filter((doc) => !doc.isProjectReadme)
        .map((a) => a.title)
        .sort(),
    ).toEqual(["Review One", "Review Three"]);
    const found = await call<{ docs: Doc[] }>("docs_search", {
      query: "Review",
      project_ids,
    });
    expect(found.docs.map((a) => a.title).sort()).toEqual(["Review One", "Review Three"]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("trash and restore signal a library reload with the committed row state", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-library-")),
    db = openDatabase(":memory:");
  let changes = 0;
  const w = new Workspace(db, undefined, () => changes++, { dataDir: root });
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  const states = async () =>
    Object.fromEntries(
      await Promise.all(
        ["active", "trashed"].map(async (state) => [
          state,
          (await call<{ items: Doc[] }>("docs_list", { state, kind: "html" })).items.map(
            (a) => a.id,
          ),
        ]),
      ),
    );
  try {
    const doc = await call<Doc>("docs_create", { kind: "html", title: "Shelf" });
    let before = changes;
    await call("docs_trash", { doc_id: doc.id });
    expect(changes).toBeGreaterThan(before);
    expect(await states()).toEqual({ active: [], trashed: [doc.id] });
    before = changes;
    await call("docs_restore", { doc_id: doc.id });
    expect(changes).toBeGreaterThan(before);
    expect(await states()).toEqual({ active: [doc.id], trashed: [] });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("doc detail reads discussions in a fixed number of queries and preserves message order and images", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-discussion-"));
  const db = openDatabase(":memory:");
  const w = new Workspace(db, () => new Date("2026-02-01T00:00:00Z"), undefined, { dataDir: root });
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    withFixturePublisher(w, name, { operation_key: randomUUID(), ...input }, owner) as Promise<T>;
  const query = spyOn(db, "query");
  try {
    const { id } = await call<Doc>("docs_create", { kind: "files" });
    const add = (body: string) =>
      call<DocThread>("doc_threads_add", {
        doc_id: id,
        input: {
          target: { kind: "doc" },
          body,
          attachments: [{ mediaType: "image/png", base64: redIcon }],
        },
      });
    const first = await add("First");
    const detail = () => {
      query.mockClear();
      const result = w.docs!.detail(id, owner);
      return { result, reads: query.mock.calls.length };
    };
    await withFixturePublisher(
      w,
      "doc_threads_claim",
      { thread_ids: [first.id], session_id: "reviewer", operation_key: randomUUID() },
      agent,
    );
    const baseline = detail().reads;
    const second = await add("Second");
    for (const thread of [first, second, first]) {
      await call("doc_comments_add", {
        thread_id: thread.id,
        input: {
          body: "Reply",
          attachments: [blueIcon, redIcon].map((base64) => ({ mediaType: "image/png", base64 })),
        },
      });
    }
    const { result, reads } = detail();
    expect(reads).toBe(baseline);
    expect(result.threads).toEqual([first, second].map((t) => w.docs!.conversations.get(t.id)));
    expect(result.threads[0].comments).toHaveLength(3);
    expect(result.threads[0].claim).not.toBeNull();
    expect(result.threads[1].comments[1].attachments).toHaveLength(2);
    expect(result.openWork?.map((item) => item.id)).toEqual([first.id, second.id].sort());
    const get = spyOn(w.docs!.store, "get");
    await call("doc_comments_add", { thread_id: first.id, input: { body: "One more" } });
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
  } finally {
    query.mockRestore();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
