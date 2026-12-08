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
