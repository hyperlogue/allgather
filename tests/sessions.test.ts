import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { startServer } from "../server/index.ts";
import {
  type Machine,
  type Operation,
  operations,
  type Principal,
  type SessionCommand,
  type SessionRuntime,
} from "../shared/contracts.ts";
import { AcpPeer } from "./fixtures/acp-peer.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";
import { fixtureAgent, fixtureOwner, fullControls } from "./fixtures/tower-controls.ts";

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for Tower state");
}
test("Tower authentication, durable command receipts, transcript replay, and live request guards", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-tower-")),
    server = await startServer({
      dataDir: root,
      port: 0,
      ownerUrl: "http://localhost:0",
      gitSyncSeconds: 0,
      managedSessions: true,
    }),
    w = server.workspace;
  const owner = fixtureOwner(w);
  let socket: WebSocket | undefined;
  let peer: AcpPeer | undefined;
  const call = <T>(name: Operation, input: Record<string, unknown> = {}, p = owner) =>
    w.execute(
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      p,
    ) as T;
  const NativeSocket = WebSocket as unknown as {
    new (url: string, options: { headers: Record<string, string> }): WebSocket;
  };
  const received: Record<string, unknown>[] = [];
  const connect = async (token: string) => {
    const s = new NativeSocket(server.settings.ownerUrl.replace("http:", "ws:") + "/tower", {
      headers: { authorization: `Bearer ${token}` },
    });
    s.onmessage = (e) => {
      const frame = JSON.parse(String(e.data));
      received.push(frame);
      peer?.receive();
      if (frame.method === "policy.push")
        s.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              policy_id: "tower",
              previous_revision: null,
              applied_revision: frame.params.revision,
              outcome: "applied",
              changed_rule_ids: [],
              reason: null,
              received_at: Date.now(),
            },
          }),
        );
    };
    await new Promise<void>((resolve, reject) => {
      s.onopen = () => resolve();
      s.onerror = () => reject(new Error("Socket failed"));
    });
    s.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "hello",
        method: "hello",
        params: {
          protocol_version: { major: 1, minor: 4 },
          host_id: "test-host",
          tower_version: "test",
          capabilities: [
            "policy-sync.v1",
            "session-status.v1",
            "acp-proxy.v1",
            "command-receipts.v1",
            "session-stream.v1",
          ],
          acp_harnesses: ["test-agent"],
          harness_controls: { "test-agent": fullControls() },
        },
      }),
    );
    await until(() => received.some((m) => m.id === "hello" && !!m.result));
    await until(() => w.one<{ n: number }>("SELECT count(*) n FROM machine_policy_reports")!.n > 0);
    return s;
  };
  try {
    const machine = call<Machine>("machines_create", { name: "Development" }),
      credential = w.executions.issueCredential(machine.id, "Test", [
        "read",
        "send",
        "acp:control",
      ]);
    expect(() =>
      call("session_launch", {
        machine_id: machine.id,
        harness: "test-agent",
        cwd: "/work/project",
      }),
    ).toThrow("configure an ACP agent");
    socket = await connect(credential.access_key);
    peer = new AcpPeer(received, (message) =>
      socket!.send(JSON.stringify({ jsonrpc: "2.0", ...message })),
    );
    call("sessions_declare", {
      target_session_id: "cli-before-managed",
      harness: "test-agent",
      source_namespace: "cli",
      native_session_id: "native-acp",
    });
    const launched = call<{ runtime: SessionRuntime; command: SessionCommand }>("session_launch", {
      machine_id: machine.id,
      harness: "test-agent",
      cwd: "/work/project",
    });
    await peer.until(() => w.executions.runtime(launched.runtime.session_id)?.state === "idle");
    expect(() =>
      call("session_prompt", {
        target_session_id: launched.runtime.session_id,
        content: [{ type: "text", text: "x".repeat(1024 * 1024) }],
      }),
    ).toThrow("session assets");
    const first = call<SessionCommand>("session_prompt", {
      target_session_id: launched.runtime.session_id,
      content: [{ type: "text", text: "Inspect this task" }],
    });
    await peer.until(() => peer!.writes.has(first.id));
    const sent = peer.writes.get(first.id)!;
    expect(JSON.parse(sent.params.frame)).toMatchObject({
      id: first.id,
      method: "session/prompt",
      params: { sessionId: "native-acp" },
    });
    socket.close();
    await until(() => w.executions.command(first.id).state === "unknown");
    received.length = 0;
    peer.reconnect(received, (message) =>
      socket!.send(JSON.stringify({ jsonrpc: "2.0", ...message })),
    );
    socket = await connect(credential.access_key);
    await peer.until(() => received.some((frame) => frame.id === sent.id));
    expect(
      received.some(
        (frame) => frame.method === "command.execute" || frame.method === "command.status",
      ),
    ).toBe(false);
    peer.accept(first.id);
    await until(() => w.executions.command(first.id).state === "acknowledged");
    const streamed: string[][] = [];
    const stopStreamed = server.updates.subscribe((topics) => streamed.push([...(topics ?? [])]));
    const update = peer.emit(launched.runtime.id, {
      method: "session/update",
      params: {
        sessionId: "native-acp",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Found a useful change" },
        },
      },
    });
    await until(() => received.some((frame) => frame.id === update.id));
    expect(streamed).toEqual([[`transcript:${launched.runtime.session_id}`]]);
    const before = w.all("SELECT id FROM session_events").length;
    socket.send(JSON.stringify({ jsonrpc: "2.0", ...update }));
    await until(() => received.filter((frame) => frame.id === update.id).length === 2);
    expect(w.all("SELECT id FROM session_events")).toHaveLength(before);
    peer.emit(launched.runtime.id, {
      id: 72,
      method: "session/request_permission",
      params: {
        sessionId: "native-acp",
        toolCall: { toolCallId: "tool-1", title: "Run the tests" },
        options: [
          { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
    await until(() => !!w.one("SELECT id FROM session_requests WHERE state='pending'"));
    stopStreamed();
    expect(streamed.at(-1)).toEqual([
      "sessions",
      `session:${launched.runtime.session_id}`,
      `transcript:${launched.runtime.session_id}`,
    ]);
    const request = call<{ id: string; revision: number }[]>("session_requests", {
      target_session_id: launched.runtime.session_id,
    })[0]!;
    expect(() =>
      call("session_reply", {
        request_id: request.id,
        expected_revision: request.revision,
        response: { outcome: { outcome: "selected", optionId: "made-up" } },
      }),
    ).toThrow("offered");
    const reply = call<SessionCommand>("session_reply", {
      request_id: request.id,
      expected_revision: request.revision,
      response: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
    await peer.until(() => w.executions.command(reply.id).state === "acknowledged");
    expect(peer.native.find((frame) => frame.id === 72)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    expect(() =>
      call("session_reply", {
        request_id: request.id,
        expected_revision: request.revision,
        response: { outcome: { outcome: "cancelled" } },
      }),
    ).toThrow("no longer live");
    const reader: Principal = {
      id: "task-bot",
      kind: "client",
      resources: fixtureResources,
      scopes: ["tasks:read", "tasks:write"],
      inlet: "mcp",
    };
    expect(() =>
      call("session_transcript_events", { target_session_id: launched.runtime.session_id }, reader),
    ).toThrow("Scope");
    expect(() =>
      call(
        "session_prompt",
        {
          target_session_id: launched.runtime.session_id,
          content: [{ type: "text", text: "unauthorized" }],
        },
        reader,
      ),
    ).toThrow("Scope");
    const privateUrl = "https://auth.example.invalid/setup?ticket=private-test-token";
    peer.emit(launched.runtime.id, {
      id: 73,
      method: "elicitation/create",
      params: { sessionId: "native-acp", mode: "url", url: privateUrl, message: "Sign in" },
    });
    await until(() =>
      call<{ payload: { url?: string } }[]>("session_requests", {
        target_session_id: launched.runtime.session_id,
      }).some((r) => r.payload.url === privateUrl),
    );
    expect(
      JSON.stringify(
        call("session_transcript_events", { target_session_id: launched.runtime.session_id }),
      ),
    ).not.toContain("private-test-token");
    call("session_transcript_import", {
      target_session_id: launched.runtime.session_id,
      source_key: "past",
      events: [{ key: "old-request", kind: "permission_request", payload: { options: [] } }],
    });
    expect(
      call<unknown[]>("session_requests", { target_session_id: launched.runtime.session_id }),
    ).toHaveLength(2);
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "legacy-request",
        method: "session.request",
        params: {},
      }),
    );
    await until(() => received.some((frame) => frame.id === "legacy-request" && !!frame.error));
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "checkout",
        method: "checkout.push",
        params: { path: "/work/project" },
      }),
    );
    await until(() => received.some((frame) => frame.id === "checkout" && !!frame.error));
    expect(call<unknown[]>("checkouts_list")).toHaveLength(0);
    call("sessions_declare", {
      target_session_id: "terminal-session",
      harness: "test-agent",
      source_namespace: "fixture",
      native_session_id: "terminal-native",
    });
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "state.push",
        params: {
          seq: 0,
          full: true,
          records: [
            {
              id: "tower-terminal",
              harness: "test-agent",
              native_session_id: "terminal-native",
              status: "idle",
              caps: { message: "hook" },
            },
          ],
        },
      }),
    );
    await until(() => !!w.one("SELECT 1 FROM tower_records WHERE tower_id='tower-terminal'"));
    const artifact = (await withFixturePublisher(
      w,
      "docs_create",
      { kind: "html", title: "Review", operation_key: randomUUID() },
      owner,
    )) as { id: string };
    await w.dispatch(
      "docs_listen",
      {
        artifact_id: artifact.id,
        session_id: "terminal-session",
        operator_kind: "agent",
        operation_key: randomUUID(),
      },
      await fixtureAgent(w, server.settings.ownerUrl),
    );
    await w.dispatch(
      "doc_threads_add",
      {
        artifact_id: artifact.id,
        input: { body: "Please revise", target: { kind: "artifact" } },
        operation_key: randomUUID(),
      },
      owner,
    );
    await w.dispatch(
      "docs_submit",
      {
        artifact_id: artifact.id,
        recipients: ["terminal-session"],
        operation_key: "send-terminal-batch",
      },
      owner,
    );
    await until(() => received.some((m) => m.method === "message.send"));
    const notification = received.find((m) => m.method === "message.send")!;
    expect(notification.params).toMatchObject({ to: "tower-terminal", from_label: "Allgather" });
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: notification.id,
        result: {
          state: "delivered",
          message_id: "delivery-1",
          method: "test",
          acknowledgement: "transport",
        },
      }),
    );
    await until(
      () =>
        w.one<{ state: string }>(
          "SELECT state FROM artifact_notifications WHERE id=?",
          String(notification.id),
        )?.state === "sent",
    );
    expect(w.artifacts!.conversations.hasPending(artifact.id)).toBe(false);
    expect(w.artifacts!.detail(artifact.id).delivery).toMatchObject({
      acknowledgement: "transport",
      message: expect.stringContaining("may hold or refuse"),
    });
    await w.dispatch(
      "docs_submit",
      {
        artifact_id: artifact.id,
        recipients: ["terminal-session"],
        operation_key: "send-terminal-batch",
      },
      owner,
    );
    expect(received.filter((m) => m.method === "message.send")).toHaveLength(1);
    const trashing = w.dispatch(
      "docs_trash",
      {
        artifact_id: artifact.id,
        comment: "Proceed with implementation",
        operation_key: "trash-with-delivery",
      },
      owner,
    );
    await until(() => received.filter((m) => m.method === "message.send").length === 2);
    expect(w.artifacts!.store.get(artifact.id).state).toBe("trashed");
    const trashNotice = received.filter((m) => m.method === "message.send")[1];
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: trashNotice.id,
        result: { state: "delivered", message_id: "delivery-2", acknowledgement: "harness" },
      }),
    );
    const trashed = (await trashing) as { notification: { state: string } };
    expect(trashed.notification.state).toBe("queued");
    expect(w.artifacts!.store.get(artifact.id).state).toBe("trashed");
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "lost",
        method: "runtime.lost",
        params: {
          runtime_id: launched.runtime.id,
          generation: launched.runtime.generation,
          owner_id: "owner-fixture",
          loss_id: "fixture-loss",
          report_revision: 1,
          termination: "confirmed",
          reason: "closed",
          observed_at: w.now(),
        },
      }),
    );
    await until(() => received.some((frame) => frame.id === "lost" && !!frame.result));
    expect(w.executions.runtime(launched.runtime.session_id)).toMatchObject({
      fenced: 1,
      connected: false,
    });
    expect(
      call<{ state: string }[]>("session_requests", {
        target_session_id: launched.runtime.session_id,
      }).some((r) => r.state === "pending"),
    ).toBe(false);
    w.executions.revokeCredential(credential.id);
    w.onChange("sessions");
    await until(() => socket!.readyState === WebSocket.CLOSED);
    expect(w.executions.machine(machine.id).connected).toBe(false);
  } finally {
    socket?.close();
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
