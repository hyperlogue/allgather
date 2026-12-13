import type { Config } from "./config.ts";
import type { Application } from "./index.ts";
import type { TowerSocket, TowerSocketData } from "./tower.ts";
import { forwardRequest } from "./worker-http.ts";

export type SocketEvent = { open: TowerSocketData } | { id: string; message?: string | Uint8Array };
export type ApplicationEvent =
  | "ready"
  | "stopped"
  | { error: string }
  | { id: string; body: string; result: Int32Array }
  | { id: string; code: number; reason: string };

export async function openWorker(settings: Config, onFailure: () => void): Promise<Application> {
  const worker = new Worker(
    import.meta.path.includes("$bunfs") || import.meta.path.includes("~BUN")
      ? "./application-worker.ts"
      : new URL("./application-worker.ts", import.meta.url),
  );
  const sockets = new Map<string, TowerSocket>();
  const stopped = new AbortController();
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let active = false;
  const fail = (message: string) => {
    if (stopped.signal.aborted) return;
    stopped.abort();
    worker.terminate();
    ready.reject(new Error(message));
    closed.resolve();
    if (active) {
      console.error(message);
      onFailure();
    }
  };
  worker.onerror = () => fail("Application worker failed");
  worker.onmessageerror = () => fail("Invalid application worker message");
  worker.addEventListener("close", () => fail("Application worker exited"));
  worker.onmessage = ({ data }: MessageEvent<ApplicationEvent>) => {
    if (data === "ready") return ready.resolve();
    if (data === "stopped") {
      stopped.abort();
      closed.resolve();
      worker.terminate();
      return;
    }
    if ("error" in data) return fail(data.error);
    const socket = sockets.get(data.id);
    if ("body" in data) {
      let sent = 0;
      try {
        sent = socket?.send(data.body) ?? 0;
      } finally {
        Atomics.store(data.result, 0, sent);
        Atomics.notify(data.result, 0);
      }
    } else socket?.close(data.code, data.reason);
  };
  worker.postMessage({ settings });
  await ready.promise;
  active = true;
  const send = (event: SocketEvent) => worker.postMessage(event);
  return {
    fetch(request, surface, peer) {
      return forwardRequest(worker, request, surface, peer, stopped.signal);
    },
    tower: {
      async authenticate(request) {
        const response = await forwardRequest(worker, request, "tower", "", stopped.signal);
        return (await response.json()) as TowerSocketData | null;
      },
      open(socket) {
        sockets.set(socket.data.connectionId, socket);
        send({ open: socket.data });
      },
      message(socket, message) {
        send({ id: socket.data.connectionId, message });
      },
      close(socket) {
        sockets.delete(socket.data.connectionId);
        send({ id: socket.data.connectionId });
      },
    },
    async close() {
      if (!stopped.signal.aborted) worker.postMessage("stop");
      await closed.promise;
    },
  };
}
