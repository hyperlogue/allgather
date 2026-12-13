import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ACP_ENVELOPE_MAX_BYTES } from "../shared/tower-acp.ts";
import { healthResponse } from "./app.ts";
import type { Surface } from "./application.ts";
import { type Config, config, docHostLabel } from "./config.ts";
import { startLocalControl } from "./control.ts";
import { Gateways } from "./gateways.ts";
import { listenerRejection, NetworkBoundary } from "./network.ts";
import { openWorker } from "./service.ts";
import type { Tower, TowerSocketData } from "./tower.ts";

const heldLocks = new Set<string>();
function lockOwnerAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}
function releaseLock(lock: string) {
  heldLocks.delete(lock);
  unlinkSync(lock);
}

export async function startServer(overrides: Partial<Config> = {}) {
  const { server, mcpServer, stop, settings } = await listen(overrides, openWorker);
  return { server, mcpServer, stop, settings };
}
export interface Application {
  fetch(request: Request, surface: Surface, peer: string): Promise<Response>;
  tower: Pick<Tower, "open" | "message" | "close"> & {
    authenticate(request: Request): TowerSocketData | null | Promise<TowerSocketData | null>;
  };
  close(): Promise<void>;
}

export async function listen<T extends Application>(
  overrides: Partial<Config>,
  open: (settings: Config, onFailure: () => void) => Promise<T>,
) {
  const settings = config(overrides);
  const ownerNetwork = new NetworkBoundary(settings.ownerTrustedProxies, settings.privateNetworks);
  const mcpNetwork = new NetworkBoundary(settings.mcpTrustedProxies, []);
  mkdirSync(settings.dataDir, { recursive: true, mode: 0o700 });
  const lock = join(settings.dataDir, "server.lock");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    const reexecuted = pid === process.pid && !heldLocks.has(lock);
    if (!reexecuted && lockOwnerAlive(pid))
      throw new Error("An allgather server already owns this data directory");
    unlinkSync(lock);
  }
  const fd = openSync(lock, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  heldLocks.add(lock);
  let application: T | undefined;
  let gateways: Gateways | undefined;
  let control: ReturnType<typeof startLocalControl> | undefined;
  let stopHttp: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const stop = () =>
    (closing ??= (async () => {
      control?.beginShutdown();
      await gateways?.stop();
      await stopHttp?.();
      await application?.close();
      await control?.close();
      releaseLock(lock);
    })());
  try {
    let mcpServer: Bun.Server<undefined> | undefined;
    const server = Bun.serve<TowerSocketData>({
      hostname: settings.hostname,
      port: settings.port,
      idleTimeout: 60,
      maxRequestBodySize: 200 * 1024 * 1024,
      async fetch(request, server) {
        const host = request.headers.get("host") ?? new URL(request.url).host;
        const docHost = docHostLabel(settings.docUrl, host) !== null;
        const rejected = listenerRejection(
          request,
          docHost ? `http://${host}` : settings.ownerUrl,
          "private",
        );
        if (rejected) return rejected;
        const peer = ownerNetwork.client(server.requestIP(request)?.address ?? "", request.headers);
        if (!peer || !ownerNetwork.allowsPrivate(peer))
          return new Response("Private network required", { status: 403 });
        if (!application) return new Response("Starting", { status: 503 });
        if (docHost) return application.fetch(request, "preview", peer);
        const { pathname } = new URL(request.url);
        if (
          pathname === "/health" &&
          request.method === "GET" &&
          !request.headers.has("origin") &&
          !request.headers.has("cookie")
        )
          return healthResponse(settings.docUrl);
        if (pathname === "/tower") {
          const data = await application.tower.authenticate(request);
          if (!data) return new Response("Machine authentication required", { status: 401 });
          if (server.upgrade(request, { data })) return;
          return new Response("WebSocket upgrade required", { status: 426 });
        }
        return application.fetch(request, "private", peer);
      },
      websocket: {
        maxPayloadLength: ACP_ENVELOPE_MAX_BYTES,
        open: (socket) => application?.tower.open(socket),
        message: (socket, message) => application?.tower.message(socket, message),
        close: (socket) => application?.tower.close(socket),
      },
    });
    stopHttp = async () => {
      await mcpServer?.stop(true);
      await server.stop(true);
    };
    const originalPort = settings.port;
    if (server.port === undefined) {
      await server.stop(true);
      throw new Error("The TCP listener has no port");
    }
    settings.port = server.port;
    if (originalPort === 0 && new URL(settings.ownerUrl).port === "0") {
      const url = new URL(settings.ownerUrl);
      url.port = String(settings.port);
      settings.ownerUrl = url.origin;
      settings.docUrl = settings.docUrl.replace(/:0$/, `:${settings.port}`);
    }
    if (settings.mcpUrl && settings.mcpPort !== null) {
      mcpServer = Bun.serve({
        hostname: settings.mcpHostname,
        port: settings.mcpPort,
        idleTimeout: 60,
        maxRequestBodySize: 32 * 1024 * 1024,
        fetch(request, server) {
          const rejected = listenerRejection(request, settings.mcpUrl!, "public");
          if (rejected) return rejected;
          const peer = mcpNetwork.client(server.requestIP(request)?.address ?? "", request.headers);
          if (!peer) return new Response("Invalid proxy chain", { status: 403 });
          return (
            application?.fetch(request, "public", peer) ?? new Response("Starting", { status: 503 })
          );
        },
      });
      settings.mcpPort = mcpServer.port!;
      if (new URL(settings.mcpUrl).port === "0") {
        const url = new URL(settings.mcpUrl);
        url.port = String(settings.mcpPort);
        settings.mcpUrl = url.origin;
      }
    }
    const app = await open(settings, () => {
      process.exitCode = 1;
      void stop();
    });
    application = app;
    gateways = new Gateways(settings);
    control = startLocalControl(
      settings,
      (request) => app.fetch(request, "control", "local"),
      stop,
      () => gateways!.status(),
    );
    gateways.start();
    console.log(
      `Allgather: ${settings.ownerUrl}\nRegister your passkey with: allgather-server login --data-dir ${settings.dataDir}`,
    );
    return { server, mcpServer, app, stop, settings };
  } catch (error) {
    await stop();
    throw error;
  }
}
