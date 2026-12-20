import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";
import type { DocCommentResult } from "../shared/docs.ts";

test("selected sessions receive one frozen batch and track review and acknowledgment independently", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-batch-")),
    db = openDatabase(":memory:"),
    changes: string[] = [],
    w = new Workspace(db, undefined, (...topics) => changes.push(...topics), { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const agent = (session: string): Principal => ({
    id: session,
    kind: "client",
    inlet: "api",
    scopes: ["admin"],
    resources: fixtureResources,
  });
  const call = <T>(op: Operation, input: Record<string, unknown>, p = owner) =>
    w.dispatch(
      op,
      {
        ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}),
        ...(p === owner ? {} : { operator_kind: "agent", session_id: p.id }),
        ...input,
      },
      p,
    ) as Promise<T>;
  try {
    const { id } = await call<{ id: string }>("docs_create", { kind: "page" });
    for (const session of ["first", "second", "other"])
      await call("sessions_declare", { target_session_id: session });
    const watch = (session: string) =>
      w.access.run(agent(session), (p) =>
        w.docs!.watches.open(id, p, { operator_kind: "agent", session_id: session }, 5000),
      );
    const first = watch("first"),
      second = watch("second"),
      other = watch("other");
    const { id: thread_id } = await call<{ id: string }>("doc_threads_add", {
      doc_id: id,
      input: { target: { kind: "doc" }, body: "Trace this decision" },
    });
    await expect(
      call("docs_submit", { doc_id: id, recipients: ["first"], direct_push: true }),
    ).rejects.toThrow("authorized push connection");
    const sent = await call<{ batch_id: string }>("docs_submit", {
      doc_id: id,
      recipients: ["first", "second"],
    });
    expect(await first.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(await second.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(w.docs!.watches.current(id, other.recipient)?.info.id).toBe(other.info.id);
    const input = { doc_id: id, batch_id: sent.batch_id };
    await expect(call("docs_batch_fetch", input, agent("other"))).rejects.toThrow(
      "No discussion batch",
    );
    await expect(call("docs_batch_ack", input, agent("second"))).rejects.toThrow("Fetch");
    const detail = () => w.docs?.detail(id);
    expect(detail()?.working).toBe(false);
    changes.length = 0;
    expect(
      (await call<{ text: string }>("docs_batch_fetch", input, agent("first"))).text,
    ).toContain("Trace this decision");
    expect(changes).toContain(`doc:${id}`);
    const reviewing = (sessionId: string) => ({ sessionId, threadIds: [thread_id] });
    expect(detail()).toMatchObject({
      working: true,
      reviewActivity: [reviewing(first.recipient)],
      threads: [{ claim: null }],
    });
    await call("docs_batch_ack", input, agent("first"));
    expect(await call<unknown[]>("docs_deliveries", { doc_id: id })).toEqual([
      expect.objectContaining({ session_id: second.recipient, state: "queued" }),
      expect.objectContaining({ session_id: first.recipient, state: "acknowledged" }),
    ]);
    await call("docs_batch_fetch", input, agent("second"));
    expect(detail()?.reviewActivity).toEqual(
      expect.arrayContaining([reviewing(first.recipient), reviewing(second.recipient)]),
    );
    await call("doc_comments_add", { thread_id, input: { body: "Traced" } }, agent("first"));
    expect(detail()?.reviewActivity).toEqual([reviewing(second.recipient)]);
    await call("docs_batch_fetch", input, agent("first"));
    expect(detail()?.reviewActivity).toEqual([reviewing(second.recipient)]);
    await call("doc_threads_edit", { thread_id, input: { status: "resolved" } });
    expect(detail()?.working).toBe(false);
    expect(detail()?.reviewActivity ?? []).toEqual([]);
    await call("docs_trash", { doc_id: id });
    expect((await other.result).result).toBe("trashed");
    expect(await call<unknown[]>("docs_deliveries", { doc_id: id })).toContainEqual(
      expect.objectContaining({ session_id: second.recipient, state: "stopped" }),
    );
  } finally {
    w.docs?.watches.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a recipient of the latest feedback can resolve it with a contributor reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-resolve-"));
  const db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const first: Principal = {
    id: "first",
    kind: "client",
    inlet: "api",
    resources: fixtureResources,
    scopes: ["docs:read", "docs:contribute", "docs:notify"],
  };
  const second = { ...first, id: "second" };
  const identity = (p: Principal) => ({ operator_kind: "agent", session_id: p.id });
  const call = <T>(op: Operation, input: Record<string, unknown>, p = owner) =>
    w.dispatch(
      op,
      {
        ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}),
        ...(p === owner ? {} : identity(p)),
        ...input,
      },
      p,
    ) as Promise<T>;
  try {
    const { id: doc_id } = await call<{ id: string }>("docs_create", { kind: "page" });
    const docs = w.docs;
    if (!docs) throw new Error("Document storage unavailable");
    for (const p of [first, second]) await call("sessions_declare", { target_session_id: p.id });
    const deliver = async (p: Principal, sender = owner) => {
      const watch = w.access.run(p, (current) =>
        docs.watches.open(doc_id, current, identity(p), 5000),
      );
      const { batch_id } = await call<{ batch_id: string }>(
        "docs_submit",
        {
          doc_id,
          recipients: [p.id],
        },
        sender,
      );
      await watch.result;
      return { doc_id, batch_id };
    };
    const { id: thread_id } = await call<{ id: string }>("doc_threads_add", {
      doc_id,
      input: { target: { kind: "doc" }, body: "Rename the section" },
    });
    const request = { thread_id, input: { body: "Renamed the section to Scope.", resolve: true } };
    const initial = await deliver(first);
    await expect(call("doc_comments_add", request, first)).rejects.toMatchObject({
      code: "forbidden",
    });
    await call("docs_batch_fetch", initial, first);
    await call("doc_comments_add", { thread_id, input: { body: "Use Scope" } });
    await expect(call("doc_comments_add", request, first)).rejects.toThrow("unsent feedback");
    const selfAssigned = await deliver(second, second);
    await call("docs_batch_fetch", selfAssigned, second);
    await call("docs_batch_ack", selfAssigned, second);
    await expect(call("doc_comments_add", request, second)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call("doc_comments_add", request, first)).rejects.toMatchObject({
      code: "forbidden",
    });
    await call("doc_comments_add", { thread_id, input: { body: "Keep title case" } });
    const latest = await deliver(second);
    await call("docs_batch_fetch", latest, second);
    await call("docs_batch_ack", latest, second);
    await expect(call("doc_comments_add", request, first)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      call("doc_comments_add", { ...request, session_id: second.id }, first),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      call("doc_comments_add", { ...request, session_id: first.id }, second),
    ).rejects.toMatchObject({ code: "forbidden" });
    await call("doc_threads_claim", { thread_ids: [thread_id] }, second);
    const detail = () => docs.detail(doc_id);
    expect(detail().reviewActivity).toHaveLength(2);
    const op = { ...request, operation_key: crypto.randomUUID() };
    const reply = await call<DocCommentResult>("doc_comments_add", op, second);
    expect(reply).toMatchObject({
      threadResolved: true,
      body: request.input.body,
      author: { role: "agent", sessionId: w.sessions.resolve(second.id) },
    });
    expect(detail()).toMatchObject({
      working: false,
      unhandledCount: 0,
      threads: [{ status: "resolved", claim: null, statusUnsent: false }],
    });
    expect(docs.conversations.hasPending(doc_id)).toBe(false);
    await expect(call("doc_comments_add", request, second)).rejects.toThrow("already resolved");
    await call("doc_threads_edit", { thread_id, input: { status: "open" } });
    expect(await call<DocCommentResult>("doc_comments_add", op, second)).toEqual(reply);
    expect(detail()).toMatchObject({
      working: false,
      threads: [{ status: "open", statusUnsent: true }],
    });
    expect(detail().threads[0].comments).toHaveLength(4);
  } finally {
    w.docs?.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("background watchers receive batches addressed to their own client identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-watcher-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const client = (id: string, operator_name: string): Principal => ({
    id,
    kind: "client",
    inlet: "api",
    operator_name,
    scopes: ["docs:read", "docs:notify"],
    resources: fixtureResources,
  });
  const laptop = client("client-laptop", "Laptop CLI"),
    intruder = client("client-intruder", "Other CLI");
  const call = <T>(op: Operation, input: Record<string, unknown>, p = owner) =>
    w.dispatch(
      op,
      {
        ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}),
        ...(p === owner ? {} : { operator_kind: "user" }),
        ...input,
      },
      p,
    ) as Promise<T>;
  type Recipient = { session_id: string; label: string; ready: boolean; selected: boolean };
  const recipients = (id: string) => call<Recipient[]>("docs_recipients", { doc_id: id });
  try {
    const { id } = await call<{ id: string }>("docs_create", { kind: "page" });
    const watch = (p: Principal, identity: Record<string, unknown>) =>
      w.access.run(p, (current) =>
        w.docs!.watches.open(id, current, { operator_kind: "user", ...identity }, 5000),
      );
    expect(() => watch(laptop, {})).toThrow("watcher");
    const pid = watch(laptop, { watcher_pid: 41 }),
      named = watch(laptop, { watcher_pid: 42, watcher_name: "reviewer" });
    const listed = await recipients(id);
    const pidRecipient = listed.find((r) => r.label === "Laptop CLI · pid 41"),
      namedRecipient = listed.find((r) => r.label === "Laptop CLI · reviewer");
    for (const recipient of [pidRecipient, namedRecipient])
      expect(recipient).toMatchObject({
        ready: true,
        selected: false,
        availability: "Background watch running",
        direct_push: false,
      });
    const pidId = pidRecipient!.session_id,
      namedId = namedRecipient!.session_id;
    expect(pidId).not.toBe(namedId);
    await expect(call("sessions_declare", { target_session_id: pidId })).rejects.toThrow("watcher");
    await expect(
      call(
        "docs_batch_fetch",
        { doc_id: id, session_id: pidId, operator_kind: "agent" },
        {
          ...laptop,
          scopes: ["admin"],
        },
      ),
    ).rejects.toThrow("watcher");
    const thread = (body: string) =>
      call("doc_threads_add", { doc_id: id, input: { target: { kind: "doc" }, body } });
    await thread("Check the rollout");
    const sent = await call<{ batch_id: string }>("docs_submit", {
      doc_id: id,
      recipients: [pidId],
    });
    expect(await pid.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(w.docs!.watches.current(id, namedId)?.info.id).toBe(named.info.id);
    expect((await recipients(id)).map((r) => r.label)).not.toContain("Laptop CLI · pid 41");
    const input = { doc_id: id, batch_id: sent.batch_id, watcher_pid: 41 };
    await expect(call("docs_batch_fetch", input, intruder)).rejects.toThrow("No discussion batch");
    await expect(call("docs_batch_ack", input, intruder)).rejects.toThrow("No discussion batch");
    expect((await call<{ text: string }>("docs_batch_fetch", input, laptop)).text).toContain(
      "Check the rollout",
    );
    expect(w.docs?.detail(id).working).toBe(false);
    await call("docs_batch_ack", input, laptop);
    expect(await call<unknown[]>("docs_deliveries", { doc_id: id })).toEqual([
      expect.objectContaining({ session_id: pidId, state: "acknowledged" }),
    ]);
    const replacement = watch(laptop, { watcher_pid: 43, watcher_name: "reviewer" });
    expect(await named.result).toEqual({ result: "superseded" });
    await thread("Recheck the numbers");
    const queued = await call<{ batch_id: string }>("docs_submit", {
      doc_id: id,
      recipients: [namedId],
    });
    expect(await replacement.result).toEqual({ result: "comments", batchId: queued.batch_id });
    await thread("Nobody is watching");
    await expect(call("docs_submit", { doc_id: id, recipients: [pidId] })).rejects.toThrow(
      "active watch",
    );
    const reconnected = watch(laptop, { watcher_pid: 44, watcher_name: "reviewer" });
    expect(await reconnected.result).toEqual({ result: "comments", batchId: queued.batch_id });
  } finally {
    w.docs?.watches.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only actionable agent reads start temporary review activity and preserve claims and delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-review-"));
  const db = openDatabase(":memory:");
  let now = Date.now();
  const w = new Workspace(db, () => new Date(now), undefined, { dataDir: root });
  const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
  const client: Principal = {
    id: "client",
    kind: "client",
    inlet: "api",
    resources: fixtureResources,
    scopes: ["docs:read", "docs:contribute"],
  };
  const call = <T>(op: Operation, input: Record<string, unknown>, p = owner) =>
    w.dispatch(
      op,
      { ...(operations[op].write ? { operation_key: crypto.randomUUID() } : {}), ...input },
      p,
    ) as Promise<T>;
  try {
    const { id: doc_id } = await call<{ id: string }>("docs_create", { kind: "page" });
    const session = await call<{ id: string }>("sessions_declare", {
      target_session_id: "review",
      label: "Reviewer",
    });
    const detail = () => w.docs?.detail(doc_id);
    const fetch = { doc_id, operator_kind: "agent", session_id: "review" };
    await call("doc_comments_fetch", fetch, client);
    expect(detail()?.working).toBe(false);
    const thread = await call<{ id: string }>("doc_threads_add", {
      doc_id,
      input: { target: { kind: "doc" }, body: "Review this" },
    });
    const pending = await call("doc_comments_fetch", { doc_id });
    expect(detail()?.working).toBe(false);
    await call("doc_comments_fetch", { ...fetch, view: "pending", threads: [thread.id] }, client);
    expect(detail()?.reviewActivity).toEqual([{ sessionId: session.id, threadIds: [thread.id] }]);
    expect(detail()?.agentLabels?.[session.id]).toBe("Reviewer");
    expect(await call<unknown>("doc_comments_fetch", { doc_id })).toEqual(pending);
    now += 16 * 60_000;
    expect(detail()?.working).toBe(false);
    await call("doc_comments_fetch", { ...fetch, view: "history" }, client);
    expect(detail()?.working).toBe(true);
    await call(
      "doc_threads_release",
      { thread_ids: [thread.id], operator_kind: "agent", session_id: "review" },
      client,
    );
    expect(detail()?.working).toBe(false);
    await call(
      "doc_comments_add",
      {
        thread_id: thread.id,
        input: { body: "Fixed" },
        operator_kind: "agent",
        session_id: "review",
      },
      client,
    );
    await call("doc_comments_fetch", { ...fetch, view: "history" }, client);
    expect(detail()?.working).toBe(false);
  } finally {
    w.docs?.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
