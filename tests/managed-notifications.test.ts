import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Tower, type TowerSocketData } from "../server/tower.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Operation, SessionCommand, SessionRuntime } from "../shared/contracts.ts";
import { AppError } from "../shared/contracts.ts";
import type { MachineScope } from "../shared/tower-acp.ts";
import { AcpPeer } from "./fixtures/acp-peer.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";
import { fixtureAgent, fixtureOwner, fullControls } from "./fixtures/tower-controls.ts";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "allgather-notification-test-")),
    db = openDatabase(":memory:");
  let tower!: Tower;
  const w = new Workspace(
    db,
    () => new Date(Date.now()),
    () => tower?.wake(),
    { dataDir: root, managedSessions: true },
  );
  const owner = fixtureOwner(w);
  const agent = await fixtureAgent(w);
  tower = new Tower(w, "http://127.0.0.1:4390");
  const call = <T>(name: Operation, a: Record<string, unknown> = {}) =>
    w.execute(name, { operation_key: randomUUID(), ...a }, owner) as T;
  const artifactCall = <T>(name: Operation, a: Record<string, unknown>, p = owner) =>
    withFixturePublisher(
      w,
      name,
      {
        operation_key: randomUUID(),
        ...(name === "docs_submit" ? { recipients: [r.session_id] } : {}),
        ...a,
      },
      p,
    ) as Promise<T>;
  const m = call<Machine>("machines_create", { name: "Notification fixture" });
  const connect = (scopes: MachineScope[] = ["read", "send", "acp:control"]) => {
    const key = w.executions.issueCredential(m.id, "Fixture"),
      frames: Record<string, any>[] = [];
    const socket = {
      data: tower.authenticate(
        new Request("http://127.0.0.1:4390/tower", {
          headers: { authorization: `Bearer ${key.access_key}` },
        }),
      )!,
      send: (body: string) => {
        frames.push(JSON.parse(body));
        return 1;
      },
      close: () => tower.close(socket as unknown as ServerWebSocket<TowerSocketData>),
    } as unknown as ServerWebSocket<TowerSocketData>;
    tower.open(socket);
    const send = (message: unknown) =>
      tower.message(socket, JSON.stringify({ jsonrpc: "2.0", ...(message as object) }));
    send({
      id: "hello",
      method: "hello",
      params: {
        protocol_version: { major: 1, minor: 4 },
        host_id: "fixture-host",
        inbound_permissions: scopes.filter((s) => s !== "read"),
        tower_version: "fixture",
        capabilities: [
          "policy-sync.v1",
          "session-status.v1",
          "acp-proxy.v1",
          "command-receipts.v1",
          "session-stream.v1",
        ],
        acp_harnesses: ["fixture"],
        harness_controls: { fixture: fullControls() },
      },
    });
    const policy = frames.find((f) => f.method === "policy.push")!;
    send({
      id: policy.id,
      result: {
        policy_id: "tower",
        previous_revision: null,
        applied_revision: m.policy_revision,
        outcome: "applied",
        changed_rule_ids: [],
        reason: null,
        received_at: Date.now(),
      },
    });
    return { socket, frames, send };
  };
  let connection = connect();
  const launched = call<{ runtime: SessionRuntime; command: SessionCommand }>("session_launch", {
    machine_id: m.id,
    harness: "fixture",
    cwd: "/work/project",
  });
  const r = launched.runtime;
  const peer = new AcpPeer(connection.frames, connection.send);
  const event = async (_kind: string, payload: any, command_id: string) => {
    await peer.until(() => peer.writes.has(command_id));
    peer.accept(command_id);
    peer.emit(r.id, { id: command_id, result: { stopReason: payload.stop_reason } });
    await peer.until(() => w.executions.runtime(r.session_id)?.active_prompt_id !== command_id);
  };
  const accepted = async (command: string) => {
    await peer.until(() => peer.writes.has(command));
    peer.accept(command);
    await peer.until(() => w.executions.command(command).state === "acknowledged");
  };
  await peer.until(() => w.executions.runtime(r.session_id)?.state === "idle");
  const artifact = async () => {
    const a = await artifactCall<{ id: string }>("docs_create", {
      kind: "html",
      title: "Review fixture",
    });
    await artifactCall(
      "docs_listen",
      { artifact_id: a.id, session_id: r.session_id, operator_kind: "agent" },
      agent,
    );
    await artifactCall("doc_threads_add", {
      artifact_id: a.id,
      input: { body: "Please inspect the result", target: { kind: "artifact" } },
    });
    return a.id;
  };
  return {
    w,
    owner,
    agent,
    tower,
    call,
    artifactCall,
    artifact,
    r,
    event,
    accepted,
    peer,
    get connection() {
      return connection;
    },
    reconnect(scopes?: MachineScope[]) {
      connection = connect(scopes);
      peer.reconnect(connection.frames, connection.send);
    },
    close() {
      tower.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("managed notifications preserve provenance, serialize turns, and reconcile acceptance without generic injection", async () => {
  const f = await fixture();
  try {
    const artifact = await f.artifact();
    const active = f.call<SessionCommand>("session_prompt", {
      target_session_id: f.r.session_id,
      content: [{ type: "text", text: "Existing work" }],
    });
    const submitted = await f.artifactCall<{ notification: { command_id: string; route: string } }>(
      "docs_submit",
      { artifact_id: artifact },
    );
    const id = submitted.notification.command_id;
    expect(submitted.notification.route).toBe("managed");
    expect(f.w.executions.command(id).state).toBe("queued");
    const n = f.w.one<{ id: string; envelope: string }>(
      "SELECT id,envelope FROM artifact_notifications WHERE command_id=?",
      id,
    )!;
    expect(JSON.parse(n.envelope)).toMatchObject({
      id: n.id,
      artifactId: artifact,
      event: "submitted",
    });
    expect(f.w.executions.command(id).payload).toMatchObject({
      source: {
        kind: "artifact_notification",
        notification_id: n.id,
        artifact_id: artifact,
        event: "submitted",
      },
    });
    expect(
      f.connection.frames.some((frame) => frame.id === id || frame.method === "message.send"),
    ).toBe(false);
    await f.event("turn_end", { stop_reason: "end_turn" }, active.id);
    await f.peer.until(() => f.peer.writes.has(id));
    const sent = f.peer.writes.get(id)!;
    expect(JSON.parse(sent.params.frame)).toMatchObject({
      id,
      method: "session/prompt",
      params: { sessionId: "native-acp" },
    });
    expect(f.w.executions.runtime(f.r.session_id)?.active_prompt_id).toBe(id);
    f.reconnect();
    expect(f.w.artifacts!.notifications.latest(artifact)).toMatchObject({
      route: "managed",
      state: "unknown",
      command_id: id,
    });
    expect(
      f.connection.frames.some((frame) => frame.id === id || frame.method === "message.send"),
    ).toBe(false);
    expect(f.connection.frames.some((frame) => frame.id === sent.id)).toBe(true);
    expect(f.connection.frames.some((frame) => frame.method === "command.status")).toBe(false);
    await f.accepted(id);
    expect(f.w.artifacts!.notifications.latest(artifact)).toMatchObject({
      state: "sent",
      acknowledgement: "adapter",
      dispatch_state: "in_flight",
      turn_state: null,
      message: expect.stringContaining("model processing are unconfirmed"),
    });
    await expect(f.artifactCall("docs_submit", { artifact_id: artifact })).rejects.toThrow(
      "no unsent comments",
    );
    expect(
      f.w.all("SELECT * FROM artifact_notifications WHERE artifact_id=?", artifact),
    ).toHaveLength(1);
    expect(f.w.artifacts!.conversations.hasPending(artifact)).toBe(false);
    await f.event("turn_end", { stop_reason: "end_turn" }, id);
    expect(f.w.artifacts!.notifications.latest(artifact)?.turn_state).toBe("completed");
    expect(f.w.artifacts!.conversations.hasPending(artifact)).toBe(false);
  } finally {
    f.close();
  }
});

test("managed notification needs caller control, machine consent, and a current subscription", async () => {
  const f = await fixture();
  try {
    const artifact = await f.artifact();
    await expect(
      f.artifactCall(
        "docs_submit",
        { artifact_id: artifact },
        {
          id: "writer",
          kind: "client",
          resources: fixtureResources,
          inlet: "api",
          scopes: ["artifacts:contribute"],
        },
      ),
    ).rejects.toThrow("session prompt");
    expect(f.w.all("SELECT * FROM artifact_notifications")).toHaveLength(0);
    f.reconnect(["read", "send"]);
    const noConsent = await f.artifactCall<{ notification: { command_id: string } }>(
      "docs_submit",
      { artifact_id: artifact },
    );
    expect(f.w.executions.command(noConsent.notification.command_id).state).toBe("failed");
    expect(f.w.artifacts!.notifications.latest(artifact)).toMatchObject({
      state: "failed",
      message: expect.stringContaining("acp:control"),
    });
    expect(
      f.connection.frames.some(
        (frame) =>
          frame.method === "message.send" || frame.id === noConsent.notification.command_id,
      ),
    ).toBe(false);
    f.reconnect();
    const other = await f.artifact();
    const active = f.call<SessionCommand>("session_prompt", {
      target_session_id: f.r.session_id,
      content: [{ type: "text", text: "Hold" }],
    });
    const queued = await f.artifactCall<{ notification: { command_id: string } }>("docs_submit", {
      artifact_id: other,
    });
    await f.artifactCall(
      "docs_unlisten",
      { artifact_id: other, session_id: f.r.session_id, operator_kind: "agent" },
      f.agent,
    );
    await f.event("turn_end", { stop_reason: "end_turn" }, active.id);
    expect(f.w.executions.command(queued.notification.command_id).state).toBe("failed");
    expect(f.connection.frames.some((frame) => frame.id === queued.notification.command_id)).toBe(
      false,
    );
  } finally {
    f.close();
  }
});

test("Trash queues a final notice and retains its separate turn outcome", async () => {
  const f = await fixture();
  try {
    const artifact = await f.artifact();
    const trashing = f.artifactCall<{ notification: { state: string } }>("docs_trash", {
      artifact_id: artifact,
      comment: "Proceed with review",
      operation_key: "trash-managed",
    });
    const n = f.w.one<{ command_id: string; envelope: string }>(
      "SELECT command_id,envelope FROM artifact_notifications WHERE artifact_id=?",
      artifact,
    )!;
    expect(n.command_id).toBeTruthy();
    expect(f.w.artifacts!.store.get(artifact).state).toBe("trashed");
    expect(f.w.executions.command(n.command_id).payload).toMatchObject({
      source: { event: "trashed", lifecycle_event_id: JSON.parse(n.envelope).lifecycleEventId },
    });
    await f.accepted(n.command_id);
    expect((await trashing).notification.state).toBe("queued");
    expect(f.w.artifacts!.store.get(artifact).state).toBe("trashed");
    expect(f.w.artifacts!.notifications.latest(artifact)?.turn_state).toBeNull();
    expect(f.w.one("SELECT 1 FROM audit_operations WHERE operation='docs_trash'")).not.toBeNull();
    await f.event("turn_end", { stop_reason: "cancelled" }, n.command_id);
    expect(f.w.artifacts!.notifications.latest(artifact)).toMatchObject({
      acknowledgement: "harness",
      turn_state: "cancelled",
    });
  } finally {
    f.close();
  }
});

test("a final Trash notice waits behind an active managed turn", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const f = await fixture();
  try {
    const artifact = await f.artifact();
    const active = f.call<SessionCommand>("session_prompt", {
      target_session_id: f.r.session_id,
      content: [{ type: "text", text: "Hold" }],
    });
    const result = f
      .artifactCall("docs_trash", {
        artifact_id: artifact,
        comment: "Trash after review",
        operation_key: "trash-timeout",
      })
      .then(
        () => null,
        (error: Error) => error,
      );
    const n = f.w.one<{ command_id: string }>(
      "SELECT command_id FROM artifact_notifications WHERE artifact_id=?",
      artifact,
    )!;
    expect(f.w.executions.command(n.command_id).state).toBe("queued");
    now += 36000;
    expect(await result).toBeNull();
    expect(f.w.executions.command(n.command_id).state).toBe("queued");
    await f.event("turn_end", { stop_reason: "end_turn" }, active.id);
    await f.accepted(n.command_id);
    expect(f.w.artifacts!.store.get(artifact).state).toBe("trashed");
  } finally {
    f.close();
    clock.mockRestore();
  }
});

test("managed generation loss and native aliases never fall back to generic messaging", async () => {
  const f = await fixture();
  try {
    const artifact = await f.artifact();
    f.call("session_prompt", {
      target_session_id: f.r.session_id,
      content: [{ type: "text", text: "Hold" }],
    });
    const queued = await f.artifactCall<{ notification: { command_id: string } }>("docs_submit", {
      artifact_id: artifact,
    });
    f.w.run("UPDATE session_runtimes SET state='error',fenced=1,connected=0 WHERE id=?", f.r.id);
    f.tower.wake();
    expect(f.w.executions.command(queued.notification.command_id).state).toBe("failed");
    expect(f.w.artifacts!.notifications.target(f.r.session_id)).toBeNull();
    f.call("sessions_declare", {
      target_session_id: "native-alias",
      harness: "fixture",
      source_namespace: "fixture",
      native_session_id: "native-acp",
    });
    f.connection.send({
      method: "state.push",
      params: {
        seq: 0,
        full: true,
        records: [
          {
            id: "managed-tower-id",
            native_session_id: "native-acp",
            harness: "fixture",
            status: "idle",
            caps: { message: "hook" },
          },
        ],
      },
    });
    expect(f.w.artifacts!.notifications.target("native-alias")).toBeNull();
    expect(
      f.connection.frames.some(
        (frame) => frame.id === queued.notification.command_id || frame.method === "message.send",
      ),
    ).toBe(false);
  } finally {
    f.close();
  }
});

test("an unrelated watch leaves queued Tower delivery intact", async () => {
  const f = await fixture();
  try {
    const id = await f.artifact();
    f.call("session_prompt", {
      target_session_id: f.r.session_id,
      content: [{ type: "text", text: "Busy" }],
    });
    const queued = await f.artifactCall<{ notification: { command_id: string } }>("docs_submit", {
      artifact_id: id,
    });
    const watch = f.w.artifacts!.watches.open(
      id,
      f.owner,
      { operator_kind: "user", watcher_pid: 1 },
      1,
    );
    expect((await watch.result).result).toBe("timeout");
    expect(f.w.executions.command(queued.notification.command_id).state).toBe("queued");
  } finally {
    f.close();
  }
});
test("a Trash operation without a comment notifies the retained listener of the trashed version", async () => {
  const f = await fixture();
  try {
    const { id } = await f.artifactCall<{ id: string }>("docs_create", {
      kind: "html",
      title: "Quiet trash",
    });
    const content = {
      kind: "html",
      files: [
        {
          path: "index.html",
          mediaType: "text/html",
          base64: Buffer.from("<p>v</p>").toString("base64"),
        },
      ],
    };
    await f.artifactCall(
      "docs_publish",
      {
        artifact_id: id,
        expected_seq: 0,
        content,
        session_id: f.r.session_id,
        operator_kind: "agent",
      },
      f.agent,
    );
    const fallback = f.w.artifacts!.notifications.selected(id)?.subscription;
    expect(fallback?.mode).toBe("fallback");
    await f.artifactCall("docs_publish", { artifact_id: id, expected_seq: 1, content });
    expect(f.w.artifacts!.notifications.selected(id)?.subscription.id).toBe(fallback!.id);

    const trashing = f.artifactCall<{ notification: { state: string } }>("docs_trash", {
      artifact_id: id,
      operation_key: "trash-quiet",
    });
    const n = f.w.one<{ command_id: string; body: string; envelope: string }>(
      "SELECT command_id,body,envelope FROM artifact_notifications WHERE artifact_id=? AND event='trashed'",
      id,
    )!;
    expect(n.body.split("\n")[0]).toBe(`[allgather] ${id} — trashed at v2`);
    expect(JSON.parse(n.envelope)).toMatchObject({ versionSeq: 2, comment: null });
    expect((await trashing).notification.state).toBe("queued");
    await f.accepted(n.command_id);
    expect(f.w.artifacts!.store.get(id).state).toBe("trashed");
    expect(f.w.artifacts!.notifications.selected(id)).toBeFalsy();
  } finally {
    f.close();
  }
});

test("a Trash operation without a comment proceeds when the listener cannot be reached", async () => {
  const f = await fixture();
  try {
    const id = await f.artifact();
    const commented = await f.artifact();
    f.connection.socket.close();
    const trashed = await f.artifactCall<{ notification: { state: string; error: string } }>(
      "docs_trash",
      { artifact_id: id, operation_key: "trash-offline" },
    );
    expect(["queued", "failed"]).toContain(trashed.notification.state);
    expect(f.w.artifacts!.store.get(id).state).toBe("trashed");
    await f.artifactCall("docs_trash", {
      artifact_id: commented,
      comment: "Needs the agent",
      operation_key: "trash-offline-comment",
    });
    expect(f.w.artifacts!.store.get(commented).state).toBe("trashed");
  } finally {
    f.close();
  }
});

test("a failed final notice retries after Trash retires subscriptions and keeps the original evidence", async () => {
  const f = await fixture();
  try {
    const id = await f.artifact();
    const pending = spyOn(f.w.executions, "queueNotification").mockImplementationOnce(() => {
      throw new AppError("session_not_ready", "Still starting", 409);
    });
    const trashed = await f.artifactCall<{
      event: { id: string };
      notification: { state: string };
    }>("docs_trash", { artifact_id: id, comment: "Final note" });
    pending.mockRestore();
    expect(trashed.notification.state).toBe("failed");
    expect(f.w.artifacts!.notifications.selected(id, f.r.session_id)).toBeNull();
    const result = await f.artifactCall<{ state: string }>("docs_retry_delivery", {
      artifact_id: id,
      batch_id: trashed.event.id,
      recipient: f.r.session_id,
    });
    expect(result.state).toBe("queued");
    const list = f.w.artifacts!.notifications.trashNotices(id);
    expect(list).toContainEqual(
      expect.objectContaining({ event: "trashed", batch_id: trashed.event.id }),
    );
    await expect(
      f.artifactCall("docs_retry_delivery", {
        artifact_id: id,
        batch_id: trashed.event.id,
        recipient: f.r.session_id,
      }),
    ).rejects.toThrow("definitively failed");
  } finally {
    f.close();
  }
});
test("task watch sends one managed notification for a closing comment and status transition", async () => {
  const f = await fixture();
  try {
    const task = f.call<{ id: string; revision: number }>("tasks_create", {
      title: "Verify rollout",
    });
    await f.w.dispatch(
      "tasks_watch",
      {
        task_id: task.id,
        session_id: f.r.session_id,
        operator_kind: "agent",
        operation_key: randomUUID(),
      },
      f.agent,
    );
    f.call("tasks_resolve", {
      task_id: task.id,
      expected_revision: task.revision,
      comment: "Looks good",
    });
    const rows = f.w.all<{ command_id: string; body: string }>(
      "SELECT command_id,body FROM artifact_notifications WHERE artifact_id=? AND event='task_update'",
      task.id,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].body).toContain("completed");
    expect(rows[0].body).toContain("1 new comment");
    await f.accepted(rows[0].command_id);
  } finally {
    f.close();
  }
});
