import { expect, test } from "bun:test";
import type { Client } from "../cli/client.ts";
import { watchDoc } from "../cli/doc-watch.ts";

function clientWith(chunks: string[]) {
  const requests: unknown[][] = [];
  let cancelled = false;
  const client = {
    operator: { operator_kind: "user" },
    request: async (...args: unknown[]) => {
      requests.push(args);
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  } as unknown as Client;
  return { client, requests, cancelled: () => cancelled };
}

test("CLI consumes fragmented SSE results in one request and closes the stream", async () => {
  const f = clientWith([
    "event: ready\r\ndata: {}\r\n\r\nevent: heart",
    'beat\ndata: {}\n\nevent: result\ndata: {"result":',
    '"superseded"}\n\n',
  ]);
  expect(await watchDoc(f.client, "doc", 5)).toEqual({ result: "superseded" });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject([
    "/api/docs/doc/watch",
    { operator_kind: "user", timeout_ms: 5000 },
    { stream: true },
  ]);
  expect(f.cancelled()).toBe(true);
});

test("CLI reports SSE authorization errors and rejects truncated streams without retrying takeover", async () => {
  const f = clientWith(['event: error\ndata: {"message":"Access revoked"}\n\n']);
  await expect(watchDoc(f.client, "doc", 1)).rejects.toThrow("Access revoked");
  expect(f.cancelled()).toBe(true);
  let count = 0;
  const client = {
    operator: {},
    request: async () => {
      count++;
      return new Response("event: ready\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  } as unknown as Client;
  await expect(watchDoc(client, "doc", 1)).rejects.toThrow("disconnected before a result");
  expect(count).toBe(1);
});
