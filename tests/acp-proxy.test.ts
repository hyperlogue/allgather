import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { openDatabase } from "../server/storage.ts";
import { Tower, type TowerSocketData } from "../server/tower.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Operation, SessionCommand } from "../shared/contracts.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

type Message = Record<string, any>;
function fixture(capabilities = ["policy-sync.v1", "session-status.v1", "acp-proxy.v1"]) {
  const db = openDatabase(":memory:");
  let tower: Tower;
  const w = new Workspace(db, undefined, () => tower?.wake(), { managedSessions: true });
  const owner = fixtureOwner(w);
  tower = new Tower(w, "http://127.0.0.1:4390");
  const call = <T>(name: Operation, args: Record<string, unknown>) =>
    w.execute(name, { operation_key: randomUUID(), ...args }, owner) as T;
  const machine = call<Machine>("machines_create", { name: "ACP fixture" });
  const credential = w.executions.issueCredential(machine.id, "Fixture");
  const frames: Message[] = [];
  const data = tower.authenticate(
    new Request("http://127.0.0.1:4390/tower", {
      headers: { authorization: `Bearer ${credential.access_key}` },
    }),
  )!;
  const socket = {
    data,
    send: (text: string) => {
      frames.push(JSON.parse(text));
      return 1;
    },
    close: () => {},
  } as unknown as ServerWebSocket<TowerSocketData>;
  tower.open(socket);
  const send = (message: Message) =>
    tower.message(socket, JSON.stringify({ jsonrpc: "2.0", ...message }));
  send({
    id: "hello",
    method: "hello",
    params: {
      inbound_permissions: ["send", "acp:control"],
      protocol_version: { major: 1, minor: 4 },
      tower_version: "fixture",
      host_id: "host",
      capabilities,
      acp_harnesses: ["fixture"],
      harness_controls: { fixture: { protocol: "acp", capabilities: [], cancel_mode: "runtime" } },
    },
  });
  const policy = frames.find((frame) => frame.method === "policy.push");
  if (policy)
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
  let output = 0,
    scan = 0;
  let activePrompt: string | undefined;
  let runtime: Message = {};
  const native: Message[] = [];
  const emit = (message: Message) =>
    send({
      id: `output-${++output}`,
      method: "acp.frame",
      params: {
        runtime_id: runtime.runtime_id,
        generation: runtime.generation,
        sequence: output,
        frame: JSON.stringify({ jsonrpc: "2.0", ...message }),
      },
    });
  async function pump(done: () => boolean) {
    for (let attempt = 0; attempt < 100; attempt++) {
      while (scan < frames.length) {
        const frame = frames[scan++];
        if (frame.method === "acp.open") {
          runtime = frame.params;
          send({
            id: frame.id,
            result: {
              runtime_id: runtime.runtime_id,
              generation: runtime.generation,
              tower_session_id: "tower-session",
              owner_id: "owner",
            },
          });
        } else if (frame.method === "acp.send") {
          const message = JSON.parse(frame.params.frame);
          native.push(message);
          send({ id: frame.id, result: { sequence: frame.params.sequence } });
          if (message.method === "initialize")
            emit({
              id: message.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
                agentInfo: { name: "fixture" },
              },
            });
          else if (message.method === "session/new")
            emit({ id: message.id, result: { sessionId: "native-session", configOptions: [] } });
          else if (message.method === "session/prompt") {
            activePrompt = String(message.id);
            if (message.params.prompt[0]?.text === "question")
              emit({
                id: 72,
                method: "session/request_permission",
                params: {
                  sessionId: "native-session",
                  toolCall: { toolCallId: "tool", title: "Continue" },
                  options: [
                    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
                    { optionId: "reject_once", kind: "reject_once", name: "Deny" },
                  ],
                },
              });
            else {
              emit({
                method: "session/update",
                params: {
                  sessionId: "native-session",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Hello" },
                    vendor_field: { retained: true },
                  },
                },
              });
              emit({ id: message.id, result: { stopReason: "end_turn" } });
            }
          } else if (message.id === 72 && activePrompt) {
            emit({ id: activePrompt, result: { stopReason: "end_turn" } });
          }
        }
      }
      await Bun.sleep(0);
      if (done()) return;
    }
    throw new Error(`ACP phase did not complete: ${JSON.stringify(frames.slice(-6))}`);
  }
  return {
    w,
    db,
    tower,
    call,
    machine,
    frames,
    native,
    send,
    emit,
    pump,
    close: () => {
      tower.stop();
      db.close();
    },
  };
}

test("legacy managed peers are rejected rather than negotiated", () => {
  const f = fixture(["policy-sync.v1", "session-status.v1", "managed-acp.v1"]);
  try {
    expect(f.frames.find((frame) => frame.id === "hello")?.error.data.code).toBe(
      "acp_migration_required",
    );
  } finally {
    f.close();
  }
});

test("Allgather initializes ACP, prompts natively, and owns transcript interpretation", async () => {
  const f = fixture();
  try {
    const launched = f.call<{ session: { id: string }; command: SessionCommand }>(
      "session_launch",
      { machine_id: f.machine.id, harness: "fixture", cwd: "/work" },
    );
    await f.pump(() => f.w.executions.runtime(launched.session.id)?.state === "idle");
    const runtime = f.w.executions.runtime(launched.session.id)!;
    expect(runtime.acp_session_id).toBe("native-session");
    expect(runtime.controls?.capabilities).toContain("image_input");
    const prompt = f.call<SessionCommand>("session_prompt", {
      target_session_id: launched.session.id,
      content: [{ type: "text", text: "hello" }],
    });
    await f.pump(() => f.w.executions.command(prompt.id).state === "acknowledged");
    expect(f.native.find((frame) => frame.method === "session/prompt")?.params).toEqual({
      sessionId: "native-session",
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(f.frames.some((frame) => frame.method === "command.execute")).toBe(false);
    expect(f.w.executions.runtime(launched.session.id)?.state).toBe("idle");
    const event = f.w.one<{ payload: string }>(
      "SELECT c.payload FROM session_events e JOIN session_event_content c USING(id) WHERE e.kind='agent_message_chunk'",
    );
    expect(JSON.parse(event!.payload).vendor_field).toEqual({ retained: true });
  } finally {
    f.close();
  }
});

test("agent requests and replies remain native ACP and unknown methods reach the client", async () => {
  const f = fixture();
  try {
    const launched = f.call<{ session: { id: string }; command: SessionCommand }>(
      "session_launch",
      { machine_id: f.machine.id, harness: "fixture", cwd: "/work" },
    );
    await f.pump(() => f.w.executions.runtime(launched.session.id)?.state === "idle");
    f.emit({ id: "future", method: "vendor/unknown", params: { opaque: true } });
    await f.pump(() => f.native.some((message) => message.id === "future"));
    expect(f.native.find((message) => message.id === "future")?.error.code).toBe(-32601);
    const question = f.call<SessionCommand>("session_prompt", {
      target_session_id: launched.session.id,
      content: [{ type: "text", text: "question" }],
    });
    await f.pump(() => !!f.w.one("SELECT id FROM session_requests WHERE state='pending'"));
    const request = f.w.one<{ id: string; revision: number }>(
      "SELECT id,revision FROM session_requests WHERE state='pending'",
    )!;
    const reply = f.call<SessionCommand>("session_reply", {
      request_id: request.id,
      expected_revision: request.revision,
      response: { outcome: { outcome: "selected", optionId: "allow_once" } },
    });
    await f.pump(() => f.w.executions.command(reply.id).state === "acknowledged");
    expect(f.native.find((message) => message.id === 72)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    await f.pump(
      () =>
        f.w.executions.command(question.id).state === "acknowledged" &&
        f.w.executions.runtime(launched.session.id)?.state === "idle",
    );
  } finally {
    f.close();
  }
});
