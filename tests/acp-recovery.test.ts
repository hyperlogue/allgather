import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { openDatabase } from "../server/storage.ts";
import { Tower, type TowerSocketData } from "../server/tower.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Operation, SessionCommand, SessionRuntime } from "../shared/contracts.ts";
import { AcpPeer } from "./fixtures/acp-peer.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "acp-recovery-"));
  const db = openDatabase(":memory:");
  let tower: Tower;
  const w = new Workspace(db, undefined, () => tower?.wake(), {
    managedSessions: true,
    dataDir: root,
  });
  const owner = fixtureOwner(w);
  const call = <T>(name: Operation, args: Record<string, unknown>) =>
    w.execute(name, { operation_key: randomUUID(), ...args }, owner) as T;
  const machine = call<Machine>("machines_create", { name: "Recovery fixture" });
  const credential = w.executions.issueCredential(machine.id, "Fixture");
  tower = new Tower(w, "http://127.0.0.1:4390");
  const frames: Record<string, any>[] = [];
  const socket = {
    data: tower.authenticate(
      new Request("http://127.0.0.1:4390/tower", {
        headers: { authorization: `Bearer ${credential.access_key}` },
      }),
    )!,
    send: (body: string) => {
      frames.push(JSON.parse(body));
      return 1;
    },
    close: () => {},
  } as unknown as ServerWebSocket<TowerSocketData>;
  const send = (message: Record<string, any>) =>
    tower.message(socket, JSON.stringify({ jsonrpc: "2.0", ...message }));
  tower.open(socket);
  const hello = {
    id: "hello",
    method: "hello",
    params: {
      inbound_permissions: ["send", "acp:control"],
      protocol_version: { major: 1, minor: 4 },
      host_id: "fixture",
      tower_version: "fixture",
      capabilities: ["policy-sync.v1", "session-status.v1", "acp-proxy.v1"],
      acp_harnesses: ["fixture"],
      harness_controls: { fixture: { protocol: "acp", capabilities: [], cancel_mode: "runtime" } },
    },
  };
  const handshake = () => {
    send(hello);
    const policy = frames.findLast((frame) => frame.method === "policy.push")!;
    send({
      id: policy.id,
      result: {
        policy_id: "tower",
        previous_revision: null,
        applied_revision: 1,
        outcome: "applied",
        changed_rule_ids: [],
        reason: null,
        received_at: Date.now(),
      },
    });
  };
  handshake();
  const peer = new AcpPeer(frames, send);
  return {
    db,
    w,
    tower,
    call,
    machine,
    frames,
    send,
    peer,
    reconnect: () => {
      tower.close(socket);
      socket.data = tower.authenticate(
        new Request("http://127.0.0.1:4390/tower", {
          headers: { authorization: `Bearer ${credential.access_key}` },
        }),
      )!;
      tower.open(socket);
      handshake();
    },
    close: () => {
      tower.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
type Launch = { runtime: SessionRuntime; command: SessionCommand };

test("forced resume closes the old proxy before opening and accepts native load history", async () => {
  const f = fixture();
  try {
    const first = f.call<Launch>("session_launch", {
      machine_id: f.machine.id,
      harness: "fixture",
      cwd: "/work",
    });
    await f.peer.until(() => f.w.executions.runtime(first.runtime.session_id)?.state === "idle");
    const prompt = f.call<SessionCommand>("session_prompt", {
      target_session_id: first.runtime.session_id,
      content: [{ type: "text", text: "Pending work" }],
    });
    await f.peer.until(() => f.peer.writes.has(prompt.id));
    f.peer.accept(prompt.id);
    await f.peer.until(() => f.w.executions.command(prompt.id).state === "acknowledged");
    f.peer.closeAutomatically = false;
    const second = f.call<Launch>("session_resume", {
      target_session_id: first.runtime.session_id,
      machine_id: f.machine.id,
      cwd: "/work",
      force: true,
    });
    await f.peer.until(() => f.frames.some((frame) => frame.method === "acp.close"));
    expect(f.frames.filter((frame) => frame.method === "acp.open")).toHaveLength(1);
    const close = f.frames.find((frame) => frame.method === "acp.close")!;
    expect(close.params).toMatchObject({
      runtime_id: first.runtime.id,
      generation: first.runtime.generation,
    });
    f.peer.loadUpdates = true;
    f.send({ id: close.id, result: { closed: true } });
    await f.peer.until(() => f.w.executions.runtime(first.runtime.session_id)?.state === "idle");
    expect(f.w.executions.runtime(first.runtime.session_id)?.id).toBe(second.runtime.id);
    expect(f.peer.native.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
    expect(f.peer.native.find((frame) => frame.method === "session/load")?.params.sessionId).toBe(
      "native-acp",
    );
    expect(f.w.executions.command(prompt.id).result).toMatchObject({
      acceptance: { level: "adapter" },
      dispatch: { state: "unknown" },
    });
    f.peer.emit(first.runtime.id, { id: prompt.id, result: { stopReason: "end_turn" } });
    expect(f.w.executions.runtime(first.runtime.session_id)?.state).toBe("idle");
    const history = f.w.one<{ runtime_id: string }>(
      "SELECT s.runtime_id FROM transcript_sources s JOIN session_events e ON e.source_id=s.id WHERE e.kind='agent_message_chunk'",
    );
    expect(history?.runtime_id).toBe(second.runtime.id);
  } finally {
    f.close();
  }
});

test("native prompt rejection releases the turn without replay, and wrong generations cannot update it", async () => {
  const f = fixture();
  try {
    const first = f.call<Launch>("session_launch", {
      machine_id: f.machine.id,
      harness: "fixture",
      cwd: "/work",
    });
    await f.peer.until(() => f.w.executions.runtime(first.runtime.session_id)?.state === "idle");
    const prompt = f.call<SessionCommand>("session_prompt", {
      target_session_id: first.runtime.session_id,
      content: [{ type: "text", text: "Rejected" }],
    });
    await f.peer.until(() => f.peer.writes.has(prompt.id));
    f.peer.accept(prompt.id);
    f.peer.emit(first.runtime.id, {
      id: prompt.id,
      error: { code: -32602, message: "Invalid prompt" },
    });
    await f.peer.until(() => f.w.executions.command(prompt.id).state === "failed");
    expect(f.w.executions.runtime(first.runtime.session_id)?.active_prompt_id).toBeNull();
    expect(f.w.executions.runtime(first.runtime.session_id)?.state).toBe("idle");
    f.send({
      id: "stale",
      method: "acp.frame",
      params: {
        runtime_id: first.runtime.id,
        generation: "stale",
        sequence: 99,
        frame: '{"jsonrpc":"2.0","id":1,"result":{}}',
      },
    });
    expect(f.frames.find((frame) => frame.id === "stale")?.error.data.code).toBe(
      "runtime_conflict",
    );
    expect(f.peer.native.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
  } finally {
    f.close();
  }
});

test("client resolves attachments to native ACP content and rejects oversized prompts before sending", async () => {
  const f = fixture();
  try {
    const first = f.call<Launch>("session_launch", {
      machine_id: f.machine.id,
      harness: "fixture",
      cwd: "/work",
    });
    await f.peer.until(() => f.w.executions.runtime(first.runtime.session_id)?.state === "idle");
    const blob = await f.w.blobs!.put(Buffer.from("image fixture"));
    const asset = f.w.executions.attachAsset(
      first.runtime.session_id,
      null,
      blob,
      "image/png",
      "image.png",
    );
    const prompt = f.call<SessionCommand>("session_prompt", {
      target_session_id: first.runtime.session_id,
      content: [{ type: "image", asset_id: asset!.id }],
    });
    await f.peer.until(() => f.peer.writes.has(prompt.id));
    expect(f.peer.native.find((frame) => frame.id === prompt.id)?.params.prompt).toEqual([
      {
        type: "image",
        mimeType: "image/png",
        data: Buffer.from("image fixture").toString("base64"),
      },
    ]);
    f.peer.accept(prompt.id);
    f.peer.emit(first.runtime.id, { id: prompt.id, result: { stopReason: "end_turn" } });
    await f.peer.until(
      () => f.w.executions.runtime(first.runtime.session_id)?.active_prompt_id === null,
    );
    const large = await f.w.blobs!.put(Buffer.alloc(800_000));
    const largeAsset = f.w.executions.attachAsset(
      first.runtime.session_id,
      null,
      large,
      "image/png",
      "large.png",
    );
    const rejected = f.call<SessionCommand>("session_prompt", {
      target_session_id: first.runtime.session_id,
      content: [{ type: "image", asset_id: largeAsset!.id }],
    });
    await f.peer.until(() => f.w.executions.command(rejected.id).state === "failed");
    expect(f.peer.native.some((frame) => frame.id === rejected.id)).toBe(false);
    expect(f.w.executions.command(rejected.id).result).toMatchObject({
      dispatch: { transport_written: false },
      error: { may_have_effect: false },
    });
    expect(f.w.executions.runtime(first.runtime.session_id)?.state).toBe("idle");
  } finally {
    f.close();
  }
});

test("request-scoped initialization forms survive a transient Tower reconnect", async () => {
  const f = fixture();
  try {
    f.peer.initializeAutomatically = false;
    const first = f.call<Launch>("session_launch", {
      machine_id: f.machine.id,
      harness: "fixture",
      cwd: "/work",
    });
    await f.peer.until(() => f.peer.writes.has(`${first.command.id}/initialize`));
    f.peer.emit(first.runtime.id, {
      id: "setup",
      method: "elicitation/create",
      params: {
        requestId: `${first.command.id}/initialize`,
        mode: "form",
        message: "Private setup",
        requestedSchema: {
          type: "object",
          properties: { email: { type: "string", format: "email" } },
          required: ["email"],
        },
      },
    });
    const before = f.w.one<{ id: string; revision: number }>(
      "SELECT id,revision FROM session_requests WHERE state='pending'",
    )!;
    expect(before).not.toBeNull();
    f.w.run("UPDATE session_commands SET state='unknown' WHERE id=?", first.command.id);
    f.reconnect();
    const after = f.w.one<{ id: string; revision: number; state: string }>(
      "SELECT id,revision,state FROM session_requests WHERE id=?",
      before.id,
    )!;
    expect(after.state).toBe("pending");
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(() =>
      f.call("session_reply", {
        request_id: after.id,
        expected_revision: after.revision,
        response: { action: "accept", content: { email: "invalid" } },
      }),
    ).toThrow("requested form");
    const reply = f.call<SessionCommand>("session_reply", {
      request_id: after.id,
      expected_revision: after.revision,
      response: { action: "accept", content: { email: "fixture@example.invalid" } },
    });
    await f.peer.until(() => f.w.executions.command(reply.id).state === "acknowledged");
    expect(f.peer.native.find((frame) => frame.id === "setup")?.result).toEqual({
      action: "accept",
      content: { email: "fixture@example.invalid" },
    });
    expect(f.peer.native.filter((frame) => frame.method === "initialize")).toHaveLength(1);
  } finally {
    f.close();
  }
});
