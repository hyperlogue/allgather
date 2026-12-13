import type { Surface } from "./application.ts";

export interface WorkerRequest {
  surface: Surface | "tower";
  peer: string;
  url: string;
  method: string;
  headers: [string, string][];
  body: boolean;
  port: MessagePort;
}

type BodyMessage = "pull" | "cancel" | "end" | "error" | Uint8Array;
interface Head {
  status: number;
  headers: [string, string][];
  body: boolean;
}

function sendBody(port: MessagePort, body: ReadableStream<Uint8Array> | null, closeAfter = false) {
  const reader = body?.getReader();
  return async (message: "pull" | "cancel") => {
    if (!reader) return;
    try {
      if (message === "cancel") return await reader.cancel();
      const chunk = await reader.read();
      port.postMessage(chunk.done ? "end" : chunk.value);
      if (chunk.done && closeAfter) port.close();
    } catch {
      port.postMessage("error");
      if (closeAfter) port.close();
    }
  };
}

function receiveBody(port: MessagePort, onCancel?: () => void) {
  let done = false;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        port.postMessage("pull");
      },
      cancel() {
        done = true;
        port.postMessage("cancel");
        onCancel?.();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    push(message: "end" | "error" | Uint8Array) {
      if (done) return;
      done = typeof message === "string";
      if (message === "end") controller.close();
      else if (message === "error") controller.error(new Error("Stream interrupted"));
      else controller.enqueue(message);
    },
  };
}

export function forwardRequest(
  worker: Worker,
  request: Request,
  surface: WorkerRequest["surface"],
  peer: string,
  stopped: AbortSignal,
) {
  const { port1: port, port2 } = new MessageChannel();
  const upload = sendBody(port, request.body);
  return new Promise<Response>((resolve, reject) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      request.signal.removeEventListener("abort", abort);
      stopped.removeEventListener("abort", abort);
      void upload("cancel");
      port.close();
    };
    const download = receiveBody(port, finish);
    const abort = () => {
      port.postMessage("cancel");
      download.push("error");
      reject(new Error("Request interrupted"));
      finish();
    };
    if (request.signal.aborted || stopped.aborted) return abort();
    request.signal.addEventListener("abort", abort, { once: true });
    stopped.addEventListener("abort", abort, { once: true });
    port.onmessage = ({ data }: MessageEvent<BodyMessage | Head>) => {
      if (finished) return;
      if (data === "pull" || data === "cancel") return void upload(data);
      if (typeof data === "object" && "status" in data) {
        resolve(
          new Response(data.body ? download.stream : null, {
            status: data.status,
            headers: data.headers,
          }),
        );
        if (!data.body) finish();
      } else {
        if (data === "error") reject(new Error("Application failed"));
        download.push(data);
        if (typeof data === "string") finish();
      }
    };
    worker.postMessage(
      {
        url: request.url,
        method: request.method,
        headers: [...request.headers],
        body: !!request.body,
        port: port2,
        surface,
        peer,
      } satisfies WorkerRequest,
      [port2],
    );
  });
}

export async function respond(
  data: WorkerRequest,
  handle: (request: Request) => Promise<Response>,
) {
  const { port } = data;
  const abort = new AbortController();
  const upload = receiveBody(port);
  let download: ReturnType<typeof sendBody> | undefined;
  port.onmessage = ({ data }: MessageEvent<BodyMessage>) => {
    if (data === "cancel") {
      abort.abort();
      upload.push("error");
      void download?.("cancel");
      port.close();
    } else if (data === "pull") void download?.(data);
    else upload.push(data);
  };
  try {
    const request = new Request(data.url, {
      method: data.method,
      headers: data.headers,
      body: data.body ? upload.stream : null,
      signal: abort.signal,
    });
    const response = await handle(request);
    if (abort.signal.aborted) return await response.body?.cancel();
    download = sendBody(port, response.body, true);
    port.postMessage({
      status: response.status,
      headers: [...response.headers],
      body: !!response.body,
    } satisfies Head);
    if (!response.body) port.close();
  } catch {
    port.postMessage("error");
    port.close();
  }
}
