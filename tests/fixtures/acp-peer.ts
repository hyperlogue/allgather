type Frame = Record<string, any>;

export class AcpPeer {
  closeAutomatically = true;
  initializeAutomatically = true;
  loadUpdates = false;
  readonly native: Frame[] = [];
  readonly writes = new Map<string, Frame>();
  private output = new Map<string, number>();
  private bindings = new Map<string, Frame>();
  private scanned = 0;
  constructor(
    public frames: Frame[],
    private send: (message: Frame) => void,
  ) {}
  reconnect(frames: Frame[], send: (message: Frame) => void) {
    this.frames = frames;
    this.send = send;
    this.scanned = 0;
  }
  receive() {
    while (this.scanned < this.frames.length) {
      const frame = this.frames[this.scanned++];
      if (frame.method === "acp.open") {
        this.bindings.set(frame.params.runtime_id, frame.params);
        this.send({
          id: frame.id,
          result: {
            runtime_id: frame.params.runtime_id,
            generation: frame.params.generation,
            tower_session_id: "managed-tower-id",
            owner_id: "owner-fixture",
          },
        });
      } else if (frame.method === "acp.close" && this.closeAutomatically)
        this.send({ id: frame.id, result: { closed: true } });
      else if (frame.method === "acp.send") {
        const message = JSON.parse(frame.params.frame);
        this.native.push(message);
        if (message.id !== undefined) this.writes.set(String(message.id), frame);
        if (message.method === "session/prompt") continue;
        this.send({ id: frame.id, result: { sequence: frame.params.sequence } });
        if (message.method === "initialize" && this.initializeAutomatically)
          this.emit(frame.params.runtime_id, {
            id: message.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
            },
          });
        else if (message.method === "session/new")
          this.emit(frame.params.runtime_id, {
            id: message.id,
            result: { sessionId: "native-acp" },
          });
        else if (message.method === "session/load") {
          if (this.loadUpdates)
            this.emit(frame.params.runtime_id, {
              method: "session/update",
              params: {
                sessionId: message.params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Restored history" },
                },
              },
            });
          this.emit(frame.params.runtime_id, { id: message.id, result: {} });
        }
      }
    }
  }
  bind(runtime: Frame) {
    this.bindings.set(runtime.id, { runtime_id: runtime.id, generation: runtime.generation });
  }
  emit(runtime: string, message: Frame) {
    const binding = this.bindings.get(runtime)!;
    const sequence = (this.output.get(runtime) ?? 0) + 1;
    this.output.set(runtime, sequence);
    const envelope = {
      id: `output-${runtime}-${sequence}`,
      method: "acp.frame",
      params: {
        runtime_id: runtime,
        generation: binding.generation,
        sequence,
        frame: JSON.stringify({ jsonrpc: "2.0", ...message }),
      },
    };
    this.send(envelope);
    return envelope;
  }
  accept(command: string) {
    const frame = this.writes.get(command);
    if (!frame) throw new Error(`No native request for ${command}`);
    this.send({ id: frame.id, result: { sequence: frame.params.sequence } });
  }
  async until(check: () => boolean) {
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      this.receive();
      await Bun.sleep(1);
      if (check()) return;
    }
    throw new Error("ACP fixture did not reach the awaited state");
  }
}
