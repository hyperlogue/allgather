import { AppError, type SessionCommand, type SessionRuntime } from "../shared/contracts.ts";
import { ACP_FRAME_MAX_BYTES, type SessionControls } from "../shared/tower-acp.ts";
import { runtimeChangeTopics, sessionChangeTopics, transcriptTopic } from "./change-topics.ts";
import { canonical, uid, type Workspace } from "./workspace.ts";

type ObjectValue = Record<string, unknown>;
type Pending = {
  machine: string;
  message: ObjectValue;
  sent: number;
  resolve: (v: ObjectValue) => void;
  reject: (e: Error) => void;
};
type Call = { command: string; resolve: (v: ObjectValue) => void; reject: (e: Error) => void };
type Connection = {
  runtime: SessionRuntime;
  input: number;
  output: number;
  sending: Promise<void>;
  calls: Map<string, Call>;
  requests: Map<
    string,
    {
      native: string | number;
      kind: "permission" | "elicitation";
      params: ObjectValue;
      command: string;
    }
  >;
  config: ObjectValue[];
};
const runtimeEventKinds = new Set(["config_option_update", "runtime_state", "turn_end", "gap"]);
export class AcpClient {
  private stopped = false;
  private closing = new Set<string>();
  private pending = new Map<string, Pending>();
  private connections = new Map<string, Connection>();
  constructor(
    private w: Workspace,
    private send: (machine: string, message: ObjectValue) => number,
  ) {}
  private connection(runtime: SessionRuntime): Connection {
    let connection = this.connections.get(runtime.id);
    if (connection && connection.runtime.generation !== runtime.generation)
      throw new AppError("runtime_conflict", "ACP generation changed", 409);
    if (!connection) {
      const row = this.w.one<{ input_sequence: number; output_sequence: number }>(
        "SELECT * FROM acp_connections WHERE runtime_id=?",
        runtime.id,
      );
      if (row)
        throw new AppError(
          "acp_client_restarted",
          "The ACP client restarted. Close this connection and resume in a new connection.",
          409,
        );
      this.w.run(
        "INSERT INTO acp_connections(runtime_id,generation,input_sequence,output_sequence) VALUES(?,?,0,0)",
        runtime.id,
        runtime.generation,
      );
      connection = {
        runtime,
        input: 0,
        output: 0,
        sending: Promise.resolve(),
        calls: new Map(),
        requests: new Map(),
        config: [],
      };
      this.connections.set(runtime.id, connection);
    }
    connection.runtime = runtime;
    return connection;
  }
  private rpc(machine: string, method: string, params: ObjectValue): Promise<ObjectValue> {
    const id = `acp/${uid("call")}`;
    return new Promise((resolve, reject) => {
      const message = { jsonrpc: "2.0", id, method, params };
      this.pending.set(id, { machine, message, sent: Date.now(), resolve, reject });
      this.send(machine, message);
    });
  }
  result(machine: string, message: ObjectValue): boolean {
    const id = String(message.id),
      pending = this.pending.get(id);
    if (!pending) return id.startsWith("acp/");
    if (pending.machine !== machine)
      throw new AppError("acp_owner", "ACP reply belongs to another machine", 403);
    this.pending.delete(id);
    if (message.error)
      pending.reject(new AppError("acp_transport", "ACP transport rejected the operation", 409));
    else pending.resolve((message.result ?? {}) as ObjectValue);
    return true;
  }
  wake() {
    const now = Date.now();
    for (const [id, p] of this.pending) {
      if (now - p.sent > 30000) {
        this.pending.delete(id);
        p.reject(new AppError("acp_transport_unknown", "ACP transport acceptance is unknown", 409));
      }
    }
  }
  reconnect(machine: string) {
    if (this.stopped) return;
    for (const p of this.pending.values()) if (p.machine === machine) this.send(machine, p.message);
    for (const c of this.connections.values())
      if (c.runtime.machine_id === machine && c.runtime.owner_id) {
        this.w.run("UPDATE session_runtimes SET connected=1 WHERE id=? AND fenced=0", c.runtime.id);
        for (const [source, request] of c.requests)
          this.w.executions.managed.receiveRequest(machine, {
            runtime_id: c.runtime.id,
            generation: c.runtime.generation,
            owner_id: c.runtime.owner_id,
            source_request_id: source,
            request_revision: 1,
            native_request_id: request.native,
            kind: request.kind,
            state: "pending",
            payload: request.params,
            command_id: request.command,
          });
      }
    for (const r of this.w.all<{ id: string; generation: string }>(
      "SELECT r.id,r.generation FROM session_runtimes r JOIN acp_connections a ON a.runtime_id=r.id WHERE r.machine_id=? AND r.termination!='confirmed'",
      machine,
    )) {
      if (this.connections.has(r.id) || this.closing.has(r.id)) continue;
      this.closing.add(r.id);
      this.w.executions.managed.invalidate(r.id);
      this.w.run("UPDATE session_runtimes SET fenced=1,connected=0 WHERE id=?", r.id);
      void this.rpc(machine, "acp.close", { runtime_id: r.id, generation: r.generation })
        .then(() => {
          if (this.stopped) return;
          this.w.run(
            "UPDATE session_runtimes SET state='ended',termination='confirmed' WHERE id=?",
            r.id,
          );
          this.w.onChange(...runtimeChangeTopics(this.w, r.id));
        })
        .catch(() => {
          this.closing.delete(r.id);
        });
    }
  }
  private frame(c: Connection, message: ObjectValue): Promise<void> {
    const frame = JSON.stringify(message);
    if (Buffer.byteLength(frame) > ACP_FRAME_MAX_BYTES)
      return Promise.reject(new AppError("frame_too_large", "ACP frame exceeds 1 MiB", 413));
    const sending = c.sending.then(async () => {
      if (this.stopped || this.connections.get(c.runtime.id) !== c)
        throw new AppError("acp_closed", "ACP connection is closed", 409);
      const sequence = ++c.input;
      this.w.run(
        "UPDATE acp_connections SET input_sequence=? WHERE runtime_id=?",
        sequence,
        c.runtime.id,
      );
      await this.rpc(c.runtime.machine_id, "acp.send", {
        runtime_id: c.runtime.id,
        generation: c.runtime.generation,
        sequence,
        frame,
      });
    });
    c.sending = sending;
    return sending;
  }
  private call(
    c: Connection,
    id: string,
    method: string,
    params: ObjectValue,
    accepted?: () => void,
  ): Promise<ObjectValue> {
    return new Promise((resolve, reject) => {
      c.calls.set(id, { command: id.split("/")[0]!, resolve, reject });
      void this.frame(c, { jsonrpc: "2.0", id, method, params })
        .then(() => {
          if (c.calls.has(id)) accepted?.();
        })
        .catch((error) => {
          c.calls.delete(id);
          reject(error);
        });
    });
  }
  private current(c: Connection) {
    return this.w.executions.managed.owned(
      c.runtime.machine_id,
      c.runtime.id,
      c.runtime.generation,
    );
  }
  private configure(c: Connection, options: ObjectValue[]) {
    c.config = options;
    this.w.run(
      "UPDATE acp_connections SET config_options=? WHERE runtime_id=?",
      canonical(options),
      c.runtime.id,
    );
    const runtime = this.current(c);
    if (runtime?.controls?.protocol === "acp") {
      const controls: SessionControls = {
        ...runtime.controls,
        capabilities: runtime.controls.capabilities.filter(
          (capability) => capability !== "configure",
        ),
      };
      if (options.length) controls.capabilities.push("configure");
      this.w.run(
        "UPDATE session_runtimes SET controls=? WHERE id=?",
        canonical(controls),
        runtime.id,
      );
    }
  }
  private event(
    c: Connection,
    kind: string,
    payload: ObjectValue,
    command?: string,
    key = uid("acp-event"),
  ) {
    const r = this.current(c)!;
    const source = this.w.executions.source(
      r.session_id,
      r.id,
      "acp_stream",
      r.generation,
      "acp.v1",
      "partial",
    );
    this.w.executions.append(
      source,
      [{ key, kind, payload, ...(command ? { command_id: command } : {}) }],
      true,
    );
  }
  private async prompt(c: Connection, content: ObjectValue[]): Promise<ObjectValue[]> {
    const blocks: ObjectValue[] = [];
    for (const block of content) {
      if (!block.asset_id) {
        blocks.push(block);
        continue;
      }
      const asset = this.w.one<{ blob_hash: string; media_type: string; byte_length: number }>(
        "SELECT a.blob_hash,a.media_type,b.byte_length FROM session_assets a JOIN blobs b ON b.hash=a.blob_hash LEFT JOIN transcript_sources s ON s.id=a.source_id WHERE a.id=? AND a.session_id IN (SELECT member_id FROM session_members WHERE session_id=?) AND (a.source_id IS NULL OR (s.runtime_id=? AND s.source_key=?))",
        String(block.asset_id),
        this.w.sessions.get(c.runtime.session_id).id,
        c.runtime.id,
        c.runtime.generation,
      );
      if (!asset || !this.w.blobs || asset.byte_length > (ACP_FRAME_MAX_BYTES * 3) / 4)
        throw new AppError(
          "acp_input",
          "The attachment is unavailable or exceeds the ACP frame limit",
          413,
        );
      const bytes = await this.w.blobs.read(asset.blob_hash).catch(() => {
        throw new AppError("acp_input", "The attachment is unavailable", 409);
      });
      if (block.type === "image" || block.type === "audio")
        blocks.push({
          type: block.type,
          mimeType: asset.media_type,
          data: bytes.toString("base64"),
        });
      else
        blocks.push({
          type: "resource",
          resource: {
            uri: `allgather:asset/${block.asset_id}`,
            mimeType: asset.media_type,
            ...(asset.media_type.startsWith("text/")
              ? { text: bytes.toString("utf8") }
              : { blob: bytes.toString("base64") }),
          },
        });
    }
    if (Buffer.byteLength(JSON.stringify(blocks)) + 1024 > ACP_FRAME_MAX_BYTES)
      throw new AppError(
        "acp_input",
        "The prompt and attachments must fit within one 1 MiB ACP frame",
        413,
      );
    return blocks;
  }
  private receipt(
    c: Connection,
    command: SessionCommand,
    result: ObjectValue = {},
    error?: Error,
    pending = false,
  ) {
    const previous = this.w.one<{ revision: number; body: string }>(
      "SELECT revision,body FROM command_receipts WHERE command_id=?",
      command.id,
    );
    const before = previous ? JSON.parse(previous.body) : null;
    if (error && before?.dispatch.state === "finished") return;
    const local = error instanceof AppError && error.code === "acp_input";
    const rejected = local || (error instanceof AppError && error.code === "acp_error");
    const accepted = error
      ? !rejected && before?.acceptance
      : {
          level:
            pending || command.kind === "cancel" || command.kind === "reply"
              ? "adapter"
              : "harness",
          at: this.w.now(),
        };
    this.w.executions.managed.receipt(c.runtime.machine_id, {
      command_id: command.id,
      runtime_id: c.runtime.id,
      generation: c.runtime.generation,
      receipt_revision: (previous?.revision ?? 0) + 1,
      state: error ? (rejected ? "failed" : accepted ? "accepted" : "unknown") : "accepted",
      ...(accepted ? { acceptance: accepted } : {}),
      ...(error
        ? {
            error: {
              code: rejected ? "acp_error" : "acp_result_unknown",
              message: "ACP operation did not complete successfully",
              stage: "execution",
              may_have_effect: !local,
            },
          }
        : {}),
      dispatch: {
        state: error ? (rejected ? "finished" : "unknown") : pending ? "in_flight" : "finished",
        transport_written: !local,
      },
      result: { ...before?.result, ...result },
    });
    this.sessionChanged(c.runtime.session_id);
  }
  async execute(
    machine: string,
    command: SessionCommand,
    runtime: SessionRuntime,
    payload: ObjectValue,
    expires: string,
  ) {
    if (this.stopped) return;
    let c: Connection;
    try {
      c = this.connection(runtime);
    } catch (error) {
      this.w.run(
        "UPDATE session_commands SET state='failed',result=? WHERE id=?",
        canonical({ code: error instanceof AppError ? error.code : "acp_client_error" }),
        command.id,
      );
      return;
    }
    try {
      if (command.kind === "launch" || command.kind === "resume") {
        const cleanup = payload.cleanup;
        if (Array.isArray(cleanup))
          for (const target of cleanup) {
            await this.rpc(machine, "acp.close", target as ObjectValue);
            const id = String((target as ObjectValue).runtime_id);
            this.lost(id);
            this.w.run(
              "UPDATE session_runtimes SET state='ended',termination='confirmed',fenced=1,connected=0 WHERE id=?",
              id,
            );
          }
        const opened = await this.rpc(machine, "acp.open", {
          command_id: command.id,
          session_id: command.session_id,
          runtime_id: runtime.id,
          generation: runtime.generation,
          harness: payload.harness,
          cwd: payload.cwd,
          expires_at: expires,
        });
        this.w.run(
          "UPDATE session_runtimes SET tower_session_id=?,owner_id=?,connected=1 WHERE id=?",
          String(opened.tower_session_id),
          String(opened.owner_id),
          runtime.id,
        );
        c.runtime = this.current(c)!;
        this.receipt(
          c,
          command,
          { tower_session_id: String(opened.tower_session_id), owner_id: String(opened.owner_id) },
          undefined,
          true,
        );
        const initialized = await this.call(c, `${command.id}/initialize`, "initialize", {
          protocolVersion: 1,
          clientInfo: { name: "allgather", version: "0.2.0" },
          clientCapabilities: { elicitation: { form: {}, url: {} } },
        });
        if (initialized.protocolVersion !== 1)
          throw new AppError("protocol_incompatible", "ACP agent did not negotiate version 1", 409);
        const capabilities = (initialized.agentCapabilities ?? {}) as ObjectValue;
        if (command.kind === "resume" && !capabilities.loadSession)
          throw new AppError("unsupported_control", "ACP agent does not support session/load", 409);
        const params: ObjectValue = { cwd: payload.cwd, mcpServers: [] };
        if (command.kind === "resume") {
          params.sessionId = payload.resume_session_id;
          this.w.run(
            "UPDATE session_runtimes SET acp_session_id=? WHERE id=?",
            String(payload.resume_session_id),
            runtime.id,
          );
        }
        const session = await this.call(
          c,
          `${command.id}/session`,
          command.kind === "resume" ? "session/load" : "session/new",
          params,
        );
        const sessionId =
          command.kind === "resume" ? String(payload.resume_session_id) : session.sessionId;
        if (typeof sessionId !== "string" || !sessionId)
          throw new AppError("invalid_acp_session", "ACP agent returned no session identity", 409);
        const controls: SessionControls = {
          protocol: "acp",
          capabilities: ["prompt", "permission_reply", "elicitation_reply"],
          cancel_mode: "turn",
        };
        if (capabilities.loadSession) controls.capabilities.push("resume");
        const prompt = (capabilities.promptCapabilities ?? {}) as ObjectValue;
        if (prompt.image) controls.capabilities.push("image_input");
        if (prompt.audio) controls.capabilities.push("audio_input");
        if (prompt.embeddedContext) controls.capabilities.push("resource_input");
        if (Array.isArray(session.configOptions)) {
          this.configure(c, session.configOptions as ObjectValue[]);
          if (c.config.length) controls.capabilities.push("configure");
        }
        this.w.run(
          "UPDATE session_runtimes SET acp_session_id=?,connected=1,state='idle',controls=? WHERE id=? AND fenced=0",
          sessionId,
          canonical(controls),
          runtime.id,
        );
        c.runtime = this.current(c)!;
        this.receipt(c, command, {
          acp_session_id: sessionId,
          owner_id: String(opened.owner_id),
          tower_session_id: String(opened.tower_session_id),
        });
        this.event(c, "runtime_state", {
          state: "idle",
          acp_session_id: sessionId,
          owner_id: opened.owner_id,
          tower_session_id: opened.tower_session_id,
          controls,
        });
      } else if (command.kind === "prompt") {
        this.event(c, "runtime_state", { state: "running" });
        const result = await this.call(
          c,
          command.id,
          "session/prompt",
          {
            sessionId: runtime.acp_session_id,
            prompt: await this.prompt(c, payload.content as ObjectValue[]),
          },
          () => this.receipt(c, command, {}, undefined, true),
        );
        const outcome = result.stopReason === "cancelled" ? "cancelled" : "completed";
        this.receipt(c, command, { outcome });
        for (const [id, request] of c.requests)
          if (request.command === command.id) c.requests.delete(id);
        this.event(c, "turn_end", { outcome, stop_reason: result.stopReason }, command.id);
      } else if (command.kind === "cancel") {
        await this.frame(c, {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: runtime.acp_session_id },
        });
        this.receipt(c, command);
      } else if (command.kind === "configure") {
        for (const [configId, value] of Object.entries((payload.config ?? {}) as ObjectValue)) {
          const option = c.config.find((option) => option.id === configId);
          if (!option)
            throw new AppError(
              "unsupported_config",
              "Use a config ID advertised by the ACP agent",
              409,
            );
          const result = await this.call(
            c,
            `${command.id}/${configId}`,
            "session/set_config_option",
            { sessionId: runtime.acp_session_id, configId, value },
          );
          if (Array.isArray(result.configOptions))
            this.configure(c, result.configOptions as ObjectValue[]);
        }
        this.receipt(c, command, { outcome: "configured" });
      } else if (command.kind === "reply") {
        const source = String(payload.source_request_id),
          native = c.requests.get(source)?.native;
        if (native === undefined)
          throw new AppError("stale_request", "ACP request is no longer live", 409);
        await this.frame(c, { jsonrpc: "2.0", id: native, result: payload.response });
        c.requests.delete(source);
        this.receipt(c, command);
        const current = this.current(c);
        this.event(c, "runtime_state", {
          state: c.requests.size
            ? "waiting"
            : current?.active_prompt_id
              ? "running"
              : current?.acp_session_id
                ? "idle"
                : "starting",
        });
      }
    } catch (error) {
      if (this.stopped) return;
      this.receipt(
        c,
        command,
        {},
        error instanceof Error ? error : new Error("ACP request failed"),
      );
      if (
        command.kind === "prompt" &&
        error instanceof AppError &&
        ["acp_error", "acp_input"].includes(error.code)
      ) {
        this.event(c, "turn_end", { outcome: "failed", stop_reason: "error" }, command.id);
      }
      if (command.kind === "launch" || command.kind === "resume") {
        this.w.run("UPDATE session_runtimes SET state='error',connected=0 WHERE id=?", runtime.id);
        void this.rpc(machine, "acp.close", {
          runtime_id: runtime.id,
          generation: runtime.generation,
        }).catch(() => {});
      }
    }
    if (!this.stopped) this.sessionChanged(runtime.session_id);
  }
  receive(machine: string, input: unknown): ObjectValue {
    const p = input as { runtime_id: string; generation: string; sequence: number; frame: string };
    const runtime = this.w.executions.managed.owned(machine, p.runtime_id, p.generation);
    const c = this.connections.get(runtime.id);
    if (!c) {
      this.reconnect(machine);
      return { runtime_id: p.runtime_id, generation: p.generation, sequence: p.sequence };
    }
    if (c.runtime.generation !== p.generation)
      throw new AppError("runtime_conflict", "ACP generation changed", 409);
    if (!Number.isSafeInteger(p.sequence) || p.sequence < 1 || typeof p.frame !== "string")
      throw new AppError("invalid_acp_frame", "Invalid ACP frame envelope");
    const ack = { runtime_id: p.runtime_id, generation: p.generation, sequence: p.sequence };
    if (p.sequence <= c.output || runtime.fenced) return ack;
    if (p.sequence !== c.output + 1)
      throw new AppError("sequence_gap", "ACP output has a gap", 409);
    if (Buffer.byteLength(p.frame) > ACP_FRAME_MAX_BYTES)
      throw new AppError("frame_too_large", "ACP frame exceeds 1 MiB", 413);
    const v = JSON.parse(p.frame) as ObjectValue;
    if (v.jsonrpc !== "2.0") throw new AppError("invalid_acp_frame", "ACP requires JSON-RPC 2.0");
    let transcriptOnly = false;
    if (v.method === undefined && v.id !== undefined) {
      const pending = c.calls.get(String(v.id));
      if (pending) {
        c.calls.delete(String(v.id));
        if (v.error)
          pending.reject(new AppError("acp_error", "ACP agent rejected the request", 409));
        else pending.resolve((v.result ?? {}) as ObjectValue);
      }
    } else if (v.id !== undefined) {
      const params = (v.params ?? {}) as ObjectValue;
      const permission = v.method === "session/request_permission";
      const elicitation = v.method === "elicitation/create";
      if (permission || elicitation) {
        const current = this.current(c)!;
        const parent =
          params.sessionId === current.acp_session_id && current.acp_session_id
            ? current.active_prompt_id
            : c.calls.get(String(params.requestId))?.command;
        if (!parent || (elicitation && params.mode !== "form" && params.mode !== "url")) {
          void this.frame(c, {
            jsonrpc: "2.0",
            id: v.id,
            error: { code: -32602, message: "ACP request has no active scope or supported mode" },
          }).catch(() => {});
          c.output = p.sequence;
          this.w.run(
            "UPDATE acp_connections SET output_sequence=? WHERE runtime_id=?",
            c.output,
            runtime.id,
          );
          return ack;
        }
        const source = uid("acp-request");
        this.w.executions.managed.receiveRequest(machine, {
          runtime_id: runtime.id,
          generation: runtime.generation,
          owner_id: current.owner_id,
          source_request_id: source,
          request_revision: 1,
          native_request_id: v.id,
          kind: permission ? "permission" : "elicitation",
          state: "pending",
          payload: params,
          command_id: parent,
        });
        c.requests.set(source, {
          native: v.id as string | number,
          kind: permission ? "permission" : "elicitation",
          params,
          command: parent,
        });
        this.event(
          c,
          permission ? "permission_request" : "elicitation_request",
          { redacted: true, mode: params.mode, source_request_id: source },
          current.active_prompt_id ?? undefined,
          `acp/${p.sequence}`,
        );
        this.event(c, "runtime_state", { state: "waiting" });
      } else {
        void this.frame(c, {
          jsonrpc: "2.0",
          id: v.id,
          error: { code: -32601, message: "ACP client does not implement this method" },
        }).catch(() => {});
      }
    } else if (v.method === "session/update") {
      const params = (v.params ?? {}) as ObjectValue;
      if (params.sessionId !== this.current(c)?.acp_session_id)
        throw new AppError("acp_session_conflict", "ACP update belongs to another session", 409);
      const update = (params.update ?? {}) as ObjectValue;
      if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions))
        this.configure(c, update.configOptions as ObjectValue[]);
      transcriptOnly = !runtimeEventKinds.has(String(update.sessionUpdate));
      this.event(
        c,
        String(update.sessionUpdate ?? "acp_update"),
        update,
        this.current(c)?.active_prompt_id ?? undefined,
        `acp/${p.sequence}`,
      );
    }
    c.output = p.sequence;
    this.w.run(
      "UPDATE acp_connections SET output_sequence=? WHERE runtime_id=?",
      c.output,
      runtime.id,
    );
    if (transcriptOnly) this.w.onChange(transcriptTopic(this.w, runtime.session_id));
    else this.sessionChanged(runtime.session_id);
    return ack;
  }
  private sessionChanged(sessionId: string) {
    this.w.onChange(...sessionChangeTopics(this.w, sessionId));
  }
  lost(runtime: string) {
    const c = this.connections.get(runtime);
    if (!c) return;
    for (const call of c.calls.values())
      call.reject(new AppError("acp_closed", "ACP connection closed", 409));
    c.calls.clear();
    c.requests.clear();
    this.connections.delete(runtime);
    for (const [id, pending] of this.pending)
      if ((pending.message.params as ObjectValue)?.runtime_id === runtime) {
        this.pending.delete(id);
        pending.reject(new AppError("acp_closed", "ACP connection closed", 409));
      }
  }
  stop() {
    this.stopped = true;
    for (const pending of this.pending.values())
      pending.reject(new AppError("acp_client_closed", "ACP client stopped", 409));
    this.pending.clear();
    for (const id of this.connections.keys()) this.lost(id);
  }
}
