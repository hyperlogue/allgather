import { openApplication } from "./application.ts";
import type { Config } from "./config.ts";
import type { ApplicationEvent, SocketEvent } from "./service.ts";
import type { TowerSocket } from "./tower.ts";
import { respond, type WorkerRequest } from "./worker-http.ts";

type Command = { settings: Config } | "stop" | WorkerRequest | SocketEvent;
const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<Command>) => void;
  postMessage(event: ApplicationEvent): void;
};
const sockets = new Map<string, TowerSocket>();
let app: Awaited<ReturnType<typeof openApplication>>;
scope.onmessage = async ({ data }) => {
  if (data === "stop") {
    try {
      await app.close();
      scope.postMessage("stopped");
    } catch (error) {
      scope.postMessage({
        error: error instanceof Error ? error.message : "Application shutdown failed",
      });
    }
  } else if ("settings" in data) {
    try {
      app = await openApplication(data.settings);
      scope.postMessage("ready");
    } catch (error) {
      scope.postMessage({
        error: error instanceof Error ? error.message : "Application startup failed",
      });
    }
  } else if ("port" in data) {
    const { surface, peer } = data;
    await respond(data, async (request) => {
      if (surface !== "tower") return app.fetch(request, surface, peer);
      const credentials = app.tower.authenticate(request);
      return Response.json(credentials);
    });
  } else if ("open" in data) {
    const id = data.open.connectionId;
    const socket: TowerSocket = {
      data: { ...data.open, receipts: new Map() },
      send(body) {
        const result = new Int32Array(new SharedArrayBuffer(4));
        Atomics.store(result, 0, -2);
        scope.postMessage({ id, body, result });
        Atomics.wait(result, 0, -2, 5000);
        const sent = Atomics.load(result, 0);
        return sent === -2 ? 0 : sent;
      },
      close(code, reason) {
        scope.postMessage({ id, code, reason });
      },
    };
    sockets.set(id, socket);
    app.tower.open(socket);
  } else {
    const socket = sockets.get(data.id);
    if (!socket) return;
    if (data.message === undefined) {
      sockets.delete(data.id);
      app.tower.close(socket);
    } else
      app.tower.message(
        socket,
        typeof data.message === "string" ? data.message : Buffer.from(data.message),
      );
  }
};
