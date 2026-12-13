import { expect, test } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { openDatabase } from "../server/storage.ts";
import { Tower, type TowerSocketData } from "../server/tower.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Operation, Principal, SessionCommand } from "../shared/contracts.ts";
import { messageRequestDigest } from "../shared/session-message.ts";
import type { HarnessControls } from "../shared/tower-acp.ts";
import { fixtureOwner, fullControls } from "./fixtures/tower-controls.ts";

function fixture() {
  const db = openDatabase(":memory:");
  let tower: Tower;
  const w = new Workspace(db, undefined, () => tower?.wake(), { managedSessions: true });
  const owner = fixtureOwner(w);
  tower = new Tower(w, "http://127.0.0.1:4390");
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
      w.execute(name, { operation_key: randomUUID(), ...input }, owner) as T,
    m = call<Machine>("machines_create", { name: "Fixture" }),
    credential = w.executions.issueCredential(m.id, "Test");
  const connect = (
    major = 1,
    autoPolicy = true,
    controls: Record<string, HarnessControls> = {
      fixture: fullControls(),
      codex: fullControls("acp"),
    },
    peer = credential,
    host = "fixture-host",
  ) => {
    const frames: Record<string, unknown>[] = [],
      closed: number[] = [];
    const data = tower.authenticate(
      new Request("http://127.0.0.1:4390/tower", {
        headers: { authorization: `Bearer ${peer.access_key}` },
      }),
    )!;
    const socket = {
      data,
      send: (text: string) => {
        frames.push(JSON.parse(text));
        return 1;
      },
      close: (code: number) => {
        closed.push(code);
        tower.close(socket as unknown as ServerWebSocket<TowerSocketData>);
      },
    } as unknown as ServerWebSocket<TowerSocketData>;
    tower.open(socket);
    const send = (message: Record<string, unknown>) =>
      tower.message(socket, JSON.stringify({ jsonrpc: "2.0", ...message }));
    send({
      id: "hello",
      method: "hello",
      params: {
        inbound_permissions: ["send", "acp:control"],
        protocol_version: { major, minor: 4 },
        tower_version: "fixture",
        host_id: host,
        capabilities: [
          "policy-sync.v1",
          "session-status.v1",
          "session-status-delta.v1",
          "policy-delta.v1",
          "acp-proxy.v1",
          "command-receipts.v1",
          "session-stream.v1",
          "session-resume.v1",
          "session-force-resume.v1",
        ],
        acp_harnesses: ["fixture", "codex", "antigravity"],
        harness_controls: controls,
        policy_revision: null,
      },
    });
    if (major === 1 && autoPolicy) {
      const policy = frames.find((m) => m.method === "policy.push")!;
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
    }
    return { socket, send, frames, closed };
  };
  return {
    w,
    tower,
    m,
    call,
    connect,
    credential,
    owner,
    close: () => {
      tower.stop();
      db.close();
    },
  };
}
test("policy validation, correlated application reports, and stale ACKs preserve desired versus applied state", () => {
  const f = fixture();
  try {
    const c = f.connect(1, false);
    expect(c.frames[0]).toMatchObject({
      result: { capabilities: expect.arrayContaining(["session-status.v1"]) },
    });
    const policy = () => c.frames.filter((m) => m.method === "policy.push").at(-1)!;
    const ack = (frame: Record<string, unknown>, revision: number, outcome = "applied") =>
      c.send({
        id: frame.id,
        result: {
          policy_id: "tower",
          previous_revision: revision - 1 || null,
          applied_revision: outcome === "applied" ? revision : revision - 1,
          outcome,
          changed_rule_ids: [],
          reason: outcome === "applied" ? null : "policy_conflict",
          received_at: Date.now(),
        },
      });
    expect(f.w.executions.machine(f.m.id).policy_status).toBe("pending");
    ack(policy(), 1);
    expect(f.w.executions.machine(f.m.id).policy_status).toBe("applied");
    const rule = {
      id: "remote.rule",
      from: "*",
      to: "harness:fixture",
      action: "deny",
      created_by: "owner",
      created_at: 1,
    };
    expect(() =>
      f.call("machines_update", {
        machine_id: f.m.id,
        expected_revision: 1,
        policy: [{ ...rule, id: "invalid id" }],
      }),
    ).toThrow("Invalid");
    expect(() =>
      f.call("machines_update", { machine_id: f.m.id, expected_revision: 1, policy: [rule, rule] }),
    ).toThrow("Invalid");
    expect(f.w.executions.machine(f.m.id).policy_revision).toBe(1);
    f.call("machines_update", { machine_id: f.m.id, expected_revision: 1, policy: [rule] });
    const rejected = policy();
    ack(rejected, 2, "rejected");
    expect(f.w.executions.machine(f.m.id)).toMatchObject({
      policy_status: "rejected",
      policy_report: { requested_revision: 2, applied_revision: 1, reason: "policy_conflict" },
    });
    f.call("machines_update", { machine_id: f.m.id, expected_revision: 2, policy: [] });
    ack(policy(), 3);
    ack(rejected, 2);
    expect(f.w.executions.machine(f.m.id)).toMatchObject({
      policy_status: "applied",
      policy_report: { requested_revision: 3, applied_revision: 3 },
    });
  } finally {
    f.close();
  }
});
test("status snapshots cannot roll back across sequence replay or superseded connections", () => {
  const f = fixture();
  try {
    const a = f.connect(),
      snapshot = (seq: number, status: string) => ({
        method: "state.push",
        params: { seq, full: true, records: [{ id: "record", status }] },
      });
    a.send(snapshot(2, "running"));
    a.send(snapshot(1, "old"));
    a.send(snapshot(2, "running"));
    expect(
      JSON.parse(
        f.w.one<{ record: string }>("SELECT record FROM tower_records WHERE tower_id=?", "record")!
          .record,
      ).status,
    ).toBe("running");
    const command = f.call<{ command: SessionCommand }>("session_launch", {
      machine_id: f.m.id,
      harness: "fixture",
      cwd: "/work/project",
    }).command;
    expect(f.w.executions.command(command.id).state).toBe("sent");
    const b = f.connect();
    expect(f.w.executions.command(command.id).state).toBe("unknown");
    expect(b.frames.some((m) => m.method === "command.status")).toBe(false);
    expect(b.frames.some((m) => m.method === "acp.open")).toBe(true);
    expect(a.closed).toContain(4001);
    b.send(snapshot(0, "new connection"));
    a.send(snapshot(3, "late old socket"));
    expect(
      JSON.parse(
        f.w.one<{ record: string }>("SELECT record FROM tower_records WHERE tower_id=?", "record")!
          .record,
      ).status,
    ).toBe("new connection");
    b.send(snapshot(0, "changed replay"));
    expect(b.closed).toContain(4002);
    expect(f.w.executions.machine(f.m.id).connected).toBe(false);
    const incompatible = f.connect(2);
    expect(incompatible.frames[0]).toMatchObject({
      error: { data: { code: "protocol_incompatible" } },
    });
  } finally {
    f.close();
  }
});

test("a Tower display name delta renames the session once and survives a full resync", () => {
  const f = fixture();
  try {
    const c = f.connect();
    const record = {
      id: "local",
      harness: "codex",
      native_session_id: "thread",
      display_name: "Preview",
    };
    c.send({ method: "state.push", params: { seq: 0, full: true, records: [record] } });
    const session = f.w.sessions.get("codex:thread");
    const set = { display_name: "Release notes" };
    c.send({
      method: "state.delta",
      params: {
        seq: 1,
        base_seq: 0,
        upserts: [{ id: record.id, set, unset: [] }],
        removed: [],
      },
    });
    const renamed = {
      id: session.id,
      label: set.display_name,
      revision: session.revision + 1,
      identity_warnings: [],
    };
    expect(f.w.sessions.get(session.id)).toMatchObject(renamed);
    c.send({
      method: "state.push",
      params: { seq: 2, full: true, records: [{ ...record, ...set }] },
    });
    expect(f.w.sessions.get("codex:thread")).toMatchObject(renamed);
  } finally {
    f.close();
  }
});

test("status deltas preserve null, remove fields and records, replay exactly, and recover atomically", () => {
  const f = fixture();
  try {
    const c = f.connect();
    c.send({
      method: "state.push",
      params: {
        seq: 0,
        full: true,
        records: [{ id: "a", pid: 12, status: "running" }, { id: "b" }],
      },
    });
    const change = {
      seq: 1,
      base_seq: 0,
      upserts: [
        { id: "a", set: { status: "idle", status_detail: null }, unset: ["pid"] },
        { id: "c", set: { cwd: "/work/project" }, unset: [] },
      ],
      removed: ["b"],
    };
    c.send({ method: "state.delta", params: change });
    c.send({ method: "state.delta", params: change });
    const records = () =>
      f.w
        .all<{ record: string }>("SELECT record FROM tower_records ORDER BY tower_id")
        .map((r) => JSON.parse(r.record));
    expect(records()).toEqual([
      { id: "a", status: "idle", status_detail: null },
      { id: "c", cwd: "/work/project" },
    ]);
    expect(c.frames.at(-1)).toMatchObject({
      method: "sync.ack",
      params: { cursor: 1, rejected: [] },
    });
    c.send({ method: "state.delta", params: { ...change, seq: 2 } });
    expect(c.frames.at(-1)).toMatchObject({ method: "sync.resync" });
    expect(records()).toHaveLength(2);
    c.send({ method: "state.delta", params: { seq: 3, base_seq: 1, upserts: [], removed: ["a"] } });
    expect(records()).toHaveLength(2); // A requested full reset cannot be bypassed by another delta.
    c.send({ method: "state.push", params: { seq: 3, full: true, records: [{ id: "restored" }] } });
    c.send({
      method: "state.delta",
      params: {
        seq: 4,
        base_seq: 3,
        upserts: [{ id: "restored", set: { approvals: "private" }, unset: [] }],
        removed: [],
      },
    });
    expect(records()).toEqual([{ id: "restored" }]);
    const reconnected = f.connect();
    reconnected.send({
      method: "state.delta",
      params: { seq: 1, base_seq: 0, upserts: [], removed: ["restored"] },
    });
    expect(reconnected.frames.at(-1)).toMatchObject({ method: "sync.resync" });
    expect(records()).toEqual([{ id: "restored" }]);
  } finally {
    f.close();
  }
});

test("policy delta uses the acknowledged ordered base, coalesces, and falls back to full without stale ACK interference", () => {
  const f = fixture();
  try {
    const c = f.connect();
    const rules = Array.from({ length: 20 }, (_, i) => ({
      id: `rule-${i}`,
      from: "*",
      to: `harness:fixture-${i}`,
      action: "deny",
      created_by: "owner",
      created_at: 1,
    }));
    const policy = () =>
      c.frames.filter((m) => ["policy.push", "policy.delta"].includes(String(m.method))).at(-1)!;
    const ack = (m: Record<string, unknown>, revision: number, outcome = "applied") =>
      c.send({
        id: m.id,
        result: {
          policy_id: "tower",
          previous_revision: revision - 1,
          applied_revision: outcome === "applied" ? revision : revision - 1,
          outcome,
          changed_rule_ids: [],
          reason: outcome === "applied" ? null : "base_mismatch",
          received_at: Date.now(),
        },
      });
    f.call("machines_update", { machine_id: f.m.id, expected_revision: 1, policy: rules });
    const full = policy();
    expect(full.method).toBe("policy.push");
    ack(full, 2);
    const updated = rules.map((r, i) => (i ? r : { ...r, action: "allow" }));
    f.call("machines_update", { machine_id: f.m.id, expected_revision: 2, policy: updated });
    const delta = policy();
    expect(delta).toMatchObject({
      method: "policy.delta",
      params: {
        base_revision: 2,
        revision: 3,
        upserts: [updated[0]],
        removed: [],
        order: updated.map((r) => r.id),
      },
    });
    f.call("machines_update", {
      machine_id: f.m.id,
      expected_revision: 3,
      policy: [...updated].reverse(),
    });
    expect(policy().id).toBe(delta.id);
    ack(delta, 3, "rejected");
    const recovery = policy();
    expect(recovery).toMatchObject({
      method: "policy.push",
      params: { revision: 4, rules: [...updated].reverse() },
    });
    ack(delta, 3, "rejected");
    expect(policy().id).toBe(recovery.id);
    ack(recovery, 4);
    expect(f.w.executions.machine(f.m.id).policy_status).toBe("applied");
  } finally {
    f.close();
  }
});

test("same-host and cross-host session messages use Tower receipts and a verified recipient inbox", async () => {
  const f = fixture();
  try {
    const local = f.connect();
    const remoteMachine = f.call<Machine>("machines_create", { name: "Remote fixture" });
    const remoteKey = f.w.executions.issueCredential(remoteMachine.id, "Fixture");
    const remote = f.connect(1, true, {}, remoteKey, "remote-host");
    const record = (id: string) => ({
      id,
      harness: "codex",
      native_session_id: id,
      status: "running",
      caps: { message: "push" },
    });
    local.send({
      method: "state.push",
      params: { seq: 1, full: true, records: [record("a"), record("b")] },
    });
    remote.send({ method: "state.push", params: { seq: 1, full: true, records: [record("c")] } });
    const principal = { ...f.owner, inlet: "api" as const };
    const proof = (name: string, input: Record<string, unknown>, id: string | null) => {
      const host = id === "c" ? "remote-host" : "fixture-host";
      const key = id === "c" ? remoteKey : f.credential;
      const timestamp = Date.now();
      const payload = JSON.stringify([
        "allgather-session-message-v1",
        host,
        id,
        timestamp,
        messageRequestDigest(name, input),
      ]);
      return {
        timestamp,
        host_id: host,
        tower_id: id,
        signature: createHmac("sha256", createHash("sha256").update(key.access_key).digest())
          .update(payload)
          .digest("hex"),
      };
    };
    for (const id of ["b", "c"]) {
      const target = f.w.sessions.get("codex:" + id).id;
      const input = {
        operation_key: randomUUID(),
        target_session_id: target,
        body: "fixture message",
      };
      const signed = { ...input, proof: proof("sessions_send", input, "a") };
      expect(() => f.w.execute("sessions_send", { ...signed, body: "changed" }, principal)).toThrow(
        "proof",
      );
      expect(() =>
        f.w.execute("sessions_send", signed, { ...principal, scopes: ["sessions:read"] }),
      ).toThrow("sessions:send");
      const result = f.w.dispatch("sessions_send", signed, principal);
      const connection = id === "c" ? remote : local;
      const frame = connection.frames.findLast((m) => m.method === "message.send")!;
      expect(frame.params).toMatchObject({
        to: id,
        body: input.body,
        from_label: f.w.sessions.get("codex:a").id,
      });
      const inbox = (session: string) =>
        f.w.execute(
          "sessions_inbox",
          { session_id: target, proof: proof("sessions_inbox", {}, session) },
          principal,
        );
      (id === "c" ? local : remote).send({ id: frame.id, result: { state: "delivered" } });
      expect(inbox(id)).toMatchObject({ total: 0 });
      connection.send({ id: frame.id, result: { state: "delivered" } });
      expect(await result).toMatchObject({ state: "sent" });
      expect(inbox(id)).toMatchObject({ items: [{ body: input.body }], total: 1 });
      const selected = { target_session_id: target };
      const scoped = {
        id: "fixture-client",
        kind: "client" as const,
        scopes: ["sessions:inbox" as const],
        resources: { project_ids: "*" as const, machine_ids: "*" as const, unassigned: true },
      };
      const unscoped = {
        ...scoped,
        scopes: [],
        resources: { ...scoped.resources, machine_ids: [] },
      };
      const read = (
        caller: string | null,
        targetInput: Record<string, unknown>,
        principal: Principal,
      ) =>
        f.w.execute(
          "sessions_inbox",
          { ...targetInput, proof: proof("sessions_inbox", targetInput, caller) },
          principal,
        );
      expect(read(id, {}, unscoped)).toMatchObject({ total: 1 });
      expect(read(id, selected, unscoped)).toMatchObject({ total: 1 });
      expect(() => read("a", selected, scoped)).toThrow("own session");
      expect(read(null, selected, scoped)).toMatchObject({ total: 1 });
      expect(() => read(null, selected, unscoped)).toThrow("sessions:inbox");
      expect(() => read(null, {}, scoped)).toThrow("SESSION_ID");
      expect(() =>
        read(null, selected, { ...scoped, resources: { ...scoped.resources, machine_ids: [] } }),
      ).toThrow("not granted");
      expect(() =>
        f.w.execute("sessions_inbox", { ...selected, operator_kind: "user" }, scoped),
      ).toThrow("Invalid request");
      expect(() =>
        f.w.execute(
          "sessions_inbox",
          { ...selected, proof: proof("sessions_inbox", {}, null) },
          scoped,
        ),
      ).toThrow("proof");
      expect(inbox("a")).toMatchObject({ total: 0 });
      expect(f.w.execute("sessions_send", signed, principal)).toMatchObject({
        id: frame.id,
        state: "sent",
      });
      expect(connection.frames.filter((m) => m.id === frame.id)).toHaveLength(1);
    }
  } finally {
    f.close();
  }
});
