import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";

test("selected background sessions receive one frozen batch each and acknowledge independently", async () => {
  const root = mkdtempSync(join(tmpdir(), "doc-batch-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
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
        w.artifacts!.watches.open(id, p, { operator_kind: "agent", session_id: session }, 5000),
      );
    const first = watch("first"),
      second = watch("second"),
      other = watch("other");
    await call("doc_threads_add", {
      artifact_id: id,
      input: { target: { kind: "artifact" }, body: "Trace this decision" },
    });
    const sent = await call<{ batch_id: string }>("docs_submit", {
      artifact_id: id,
      recipients: ["first", "second"],
    });
    expect(await first.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(await second.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(w.artifacts!.watches.current(id, "other")?.info.id).toBe(other.info.id);
    const input = { artifact_id: id, batch_id: sent.batch_id };
    await expect(call("docs_batch_fetch", input, agent("other"))).rejects.toThrow(
      "No discussion batch",
    );
    await expect(call("docs_batch_ack", input, agent("second"))).rejects.toThrow("Fetch");
    expect(
      (await call<{ text: string }>("docs_batch_fetch", input, agent("first"))).text,
    ).toContain("Trace this decision");
    await call("docs_batch_ack", input, agent("first"));
    expect(await call<unknown[]>("docs_deliveries", { artifact_id: id })).toEqual([
      expect.objectContaining({ session_id: "first", state: "acknowledged" }),
      expect.objectContaining({ session_id: "second", state: "queued" }),
    ]);
    await call("docs_trash", { artifact_id: id });
    expect((await other.result).result).toBe("trashed");
    expect(await call<unknown[]>("docs_deliveries", { artifact_id: id })).toContainEqual(
      expect.objectContaining({ session_id: "second", state: "stopped" }),
    );
  } finally {
    w.artifacts?.watches.close();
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
    scopes: ["artifacts:read", "artifacts:notify"],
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
  const recipients = (id: string) => call<Recipient[]>("docs_recipients", { artifact_id: id });
  try {
    const { id } = await call<{ id: string }>("docs_create", { kind: "page" });
    const watch = (p: Principal, identity: Record<string, unknown>) =>
      w.access.run(p, (current) =>
        w.artifacts!.watches.open(id, current, { operator_kind: "user", ...identity }, 5000),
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
      });
    const pidId = pidRecipient!.session_id,
      namedId = namedRecipient!.session_id;
    expect(pidId).not.toBe(namedId);
    await expect(call("sessions_declare", { target_session_id: pidId })).rejects.toThrow("watcher");
    await expect(
      call(
        "docs_batch_fetch",
        { artifact_id: id, session_id: pidId, operator_kind: "agent" },
        {
          ...laptop,
          scopes: ["admin"],
        },
      ),
    ).rejects.toThrow("watcher");
    const thread = (body: string) =>
      call("doc_threads_add", { artifact_id: id, input: { target: { kind: "artifact" }, body } });
    await thread("Check the rollout");
    const sent = await call<{ batch_id: string }>("docs_submit", {
      artifact_id: id,
      recipients: [pidId],
    });
    expect(await pid.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(w.artifacts!.watches.current(id, namedId)?.info.id).toBe(named.info.id);
    expect((await recipients(id)).map((r) => r.label)).not.toContain("Laptop CLI · pid 41");
    const input = { artifact_id: id, batch_id: sent.batch_id, watcher_pid: 41 };
    await expect(call("docs_batch_fetch", input, intruder)).rejects.toThrow("No discussion batch");
    await expect(call("docs_batch_ack", input, intruder)).rejects.toThrow("No discussion batch");
    expect((await call<{ text: string }>("docs_batch_fetch", input, laptop)).text).toContain(
      "Check the rollout",
    );
    await call("docs_batch_ack", input, laptop);
    expect(await call<unknown[]>("docs_deliveries", { artifact_id: id })).toEqual([
      expect.objectContaining({ session_id: pidId, state: "acknowledged" }),
    ]);
    const replacement = watch(laptop, { watcher_pid: 43, watcher_name: "reviewer" });
    expect(await named.result).toEqual({ result: "superseded" });
    await thread("Recheck the numbers");
    const queued = await call<{ batch_id: string }>("docs_submit", {
      artifact_id: id,
      recipients: [namedId],
    });
    expect(await replacement.result).toEqual({ result: "comments", batchId: queued.batch_id });
    await thread("Nobody is watching");
    await expect(call("docs_submit", { artifact_id: id, recipients: [pidId] })).rejects.toThrow(
      "active watch",
    );
    const reconnected = watch(laptop, { watcher_pid: 44, watcher_name: "reviewer" });
    expect(await reconnected.result).toEqual({ result: "comments", batchId: queued.batch_id });
  } finally {
    w.artifacts?.watches.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
