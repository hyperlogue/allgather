import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureApiToken } from "../scripts/fixture-auth.ts";
import { fixtureBrowserCookie } from "../scripts/fixture-passkey.ts";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Operation, Principal } from "../shared/contracts.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const base = "https://allgather.example";
const owner: Principal = { id: "owner", kind: "owner", inlet: "api", scopes: ["admin"] };
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "allgather-watch-")),
    db = openDatabase(":memory:"),
    updates = new Updates();
  const w = new Workspace(db, undefined, () => updates.emit(), { dataDir: root });
  const auth = new Auth(db, base),
    app = createApp(w, auth, updates);
  const token = await fixtureApiToken(base, fixtureBrowserCookie(db), ["admin"], (r) =>
    app.fetch(r),
  );
  const call = (name: Operation, input: Record<string, unknown> = {}) =>
    withFixturePublisher(w, name, { operation_key: randomUUID(), ...input }, owner) as Promise<any>;
  const doc = await call("docs_create", { kind: "files" });
  const watch = async (timeout_ms = 1000, key = token) => {
    const response = await app.fetch(
      new Request(`${base}/api/docs/${doc.id}/watch`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ timeout_ms, operator_kind: "user", watcher_pid: 4242 }),
      }),
    );
    return response;
  };
  const pending = () =>
    call("doc_threads_add", {
      doc_id: doc.id,
      input: { body: "Review", target: { kind: "doc" } },
    });
  const acknowledge = async () => {
    await call("sessions_declare", { target_session_id: "test-reader" });
    const watcher = w.docs!.watches.open(
      doc.id,
      owner,
      { operator_kind: "agent", session_id: "test-reader" },
      1000,
    );
    await call("docs_submit", { doc_id: doc.id, recipients: ["test-reader"] });
    await watcher.result;
  };
  return {
    w,
    db,
    app,
    updates,
    token,
    call,
    doc,
    watch,
    pending,
    acknowledge,
    close() {
      w.docs!.watches.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("replacing a sessionless watch preserves explicit and fallback agent registrations", async () => {
  const f = await fixture();
  try {
    const id = f.doc.id;
    const fallback = await f.call("docs_listen", {
      doc_id: id,
      mode: "fallback",
      operator_kind: "agent",
      session_id: "fallback",
    });
    const explicit = await f.call("docs_listen", {
      doc_id: id,
      mode: "explicit",
      operation_key: "explicit-replay",
      operator_kind: "agent",
      session_id: "explicit",
    });
    const first = await f.watch();
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    expect(f.w.docs!.notifications.watchers(id)[0].kind).toBe("watch");
    expect(f.w.docs!.workers.get(explicit.id)?.state).toBe("active");
    expect(f.w.docs!.workers.get(fallback.id)?.state).toBe("active");
    await f.call("docs_listen", {
      doc_id: id,
      mode: "explicit",
      operation_key: "explicit-replay",
      operator_kind: "agent",
      session_id: "explicit",
    });
    expect(f.w.docs!.notifications.watchers(id)[0].kind).toBe("watch");
    const firstResult = first.text();
    const second = await f.watch();
    expect(await firstResult).toContain('"result":"superseded"');
    const secondResult = second.text();
    await f.pending();
    expect(f.w.docs!.watches.current(id)).toBeDefined();
    f.w.docs!.watches.current(id)?.finish({ result: "cancelled" });
    expect(await secondResult).toContain('"result":"cancelled"');
    expect(f.w.docs!.conversations.hasPending(id)).toBe(true);
    expect(
      f.w.docs!.notifications.selected(id, f.w.sessions.resolve("fallback"))?.subscription.id,
    ).toBe(fallback.id);
    expect(f.w.all("SELECT * FROM audit_operations WHERE operation='doc_watch'").length).toBe(2);
  } finally {
    f.close();
  }
});

test("SSE watch handles disconnect, timeout, explicit listen, trash and deletion", async () => {
  const f = await fixture();
  try {
    const id = f.doc.id;
    const cancelled = await f.watch();
    await cancelled.body!.cancel();
    await Bun.sleep(0);
    expect(f.w.docs!.watches.current(id)).toBeUndefined();
    expect(await (await f.watch(1)).text()).toContain('"result":"timeout"');
    const held = await f.watch();
    const heldText = held.text();
    await f.call("docs_listen", {
      doc_id: id,
      mode: "explicit",
      session_id: "new-listener",
      operator_kind: "agent",
    });
    const trashed = await f.watch();
    expect(await heldText).toContain('"result":"superseded"');
    const trashText = trashed.text();
    await f.call("docs_trash", { doc_id: id, comment: "Approved" });
    expect(await trashText).toContain('"result":"trashed"');
    expect(await (await f.watch()).text()).toContain('"result":"trashed"');
    await f.call("docs_restore", { doc_id: id });
    await f.acknowledge();
    const deleted = await f.watch();
    const deletedText = deleted.text();
    await expect(f.call("docs_delete", { doc_id: id })).rejects.toThrow("Trash");
    await f.call("docs_trash", { doc_id: id });
    expect(await deletedText).toContain('"result":"trashed"');
    await f.call("docs_delete", { doc_id: id });
    expect(f.w.docs!.watches.terminal(id)).toEqual({ result: "deleted" });
  } finally {
    f.close();
  }
});

test("watch requires notification access and terminates on credential revocation", async () => {
  const f = await fixture();
  try {
    const invalid = await f.app.fetch(
      new Request(`${base}/api/docs/${f.doc.id}/watch`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ timeout_ms: -1 }),
      }),
    );
    expect(invalid.status).toBe(400);
    const readOnly = await fixtureApiToken(base, fixtureBrowserCookie(f.db), ["docs:read"], (r) =>
      f.app.fetch(r),
    );
    expect((await f.watch(1000, readOnly)).status).toBe(403);
    expect(f.w.docs!.watches.current(f.doc.id)).toBeUndefined();
    const response = await f.watch();
    const output = response.text();
    f.db.exec("UPDATE oauth_tokens SET revoked=1");
    f.updates.emit();
    expect(await output).toContain("Watch access expired or was revoked");
    expect(f.w.docs!.watches.current(f.doc.id)).toBeUndefined();
  } finally {
    f.close();
  }
});

test("sessionless watches use owner attribution while session watches retain their agent identity", async () => {
  const f = await fixture();
  try {
    await f.call("docs_create", {
      kind: "files",
      operator_kind: "agent",
      session_id: "watch-session",
    });
    for (const session of [undefined, "watch-session"]) {
      const response = await f.app.fetch(
        new Request(`${base}/api/docs/${f.doc.id}/watch`, {
          method: "POST",
          headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
          body: JSON.stringify({
            timeout_ms: 1,
            operator_kind: "agent",
            agent_type: "fixture",
            ...(session ? { session_id: session } : { watcher_pid: 4242 }),
          }),
        }),
      );
      const events = await response.text();
      const sessionId = session ? f.w.sessions.resolve(session) : null;
      expect(events).toContain(
        JSON.stringify(session ? { role: "agent", sessionId } : { role: "human", sessionId }),
      );
      const audit = f.w.one<{
        operator_id: string;
        operator_kind: string;
        session_id: string | null;
      }>(
        "SELECT operator_id,operator_kind,session_id FROM audit_operations WHERE operation='doc_watch' ORDER BY rowid DESC LIMIT 1",
      );
      expect(audit).toMatchObject({
        operator_kind: session ? "agent" : "user",
        session_id: sessionId,
      });
      if (!session) expect(audit?.operator_id).toBe("operator-owner");
    }
    const limited = await fixtureApiToken(
      base,
      fixtureBrowserCookie(f.db),
      ["docs:read", "docs:notify"],
      (r) => f.app.fetch(r),
    );
    const limitedWatch = await f.watch(1, limited);
    expect(limitedWatch.status).toBe(200);
    await limitedWatch.text();
    await f.pending();
    const ack = await f.app.fetch(
      new Request(`${base}/api/operations/doc_comments_ack`, {
        method: "POST",
        headers: { authorization: `Bearer ${limited}`, "content-type": "application/json" },
        body: JSON.stringify({
          operation_key: "limited-ack",
          doc_id: f.doc.id,
          operator_kind: "user",
          receipt: f.w.docs!.conversations.snapshot(f.doc.id).acknowledgment,
        }),
      }),
    );
    expect(ack.status).toBe(404);
    expect(f.w.docs!.conversations.hasPending(f.doc.id)).toBe(true);
  } finally {
    f.close();
  }
});

test("listening warns only push-capable agents that no Tower session can reach", async () => {
  const f = await fixture();
  try {
    const listen = (session_id: string, agent_type: string) =>
      f.call("docs_listen", {
        doc_id: f.doc.id,
        operator_kind: "agent",
        agent_type,
        session_id,
      });
    for (const agent of ["claude-code", "codex", "agy"])
      expect((await listen(`push-${agent}`, agent)).listen_warning).toContain(
        "allgather doc watch",
      );
    expect(await listen("custom", "fixture")).not.toHaveProperty("listen_warning");
  } finally {
    f.close();
  }
});

test("sessionless watches wait for batches addressed to them, not unsubmitted or other comments", async () => {
  const f = await fixture();
  try {
    const id = f.doc.id,
      watches = f.w.docs!.watches;
    const anonymous = await f.app.fetch(
      new Request(`${base}/api/docs/${id}/watch`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ timeout_ms: 1, operator_kind: "user" }),
      }),
    );
    expect(anonymous.status).toBe(400);
    await f.pending();
    const unsubmitted = watches.open(id, owner, { operator_kind: "user", watcher_pid: 7 }, 100);
    expect(await unsubmitted.result).toEqual({ result: "timeout" });
    await f.call("sessions_declare", { target_session_id: "test-reader" });
    const reader = watches.open(
      id,
      owner,
      { operator_kind: "agent", session_id: "test-reader" },
      1000,
    );
    const sessionless = watches.open(id, owner, { operator_kind: "user", watcher_pid: 8 }, 300);
    const sent = await f.call("docs_submit", { doc_id: id, recipients: ["test-reader"] });
    expect(await reader.result).toEqual({ result: "comments", batchId: sent.batch_id });
    expect(await sessionless.result).toEqual({ result: "timeout" });
  } finally {
    f.close();
  }
});
