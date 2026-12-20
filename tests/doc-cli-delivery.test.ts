import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "../cli/client.ts";
import { docCommand } from "../cli/docs.ts";

test("uncertain first publication reports the original publication key and retries creation identically", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-cli-retry-"));
  const requests: { name: string; input: Record<string, unknown> }[] = [];
  const client = {
    url: "http://localhost",
    operator: { operator_kind: "user" },
    call: async (name: string, input: Record<string, unknown>) => {
      requests.push({ name, input });
      if (name === "docs_create") return { id: "doc_fixture" };
      throw new Error("Lost response");
    },
  } as unknown as Client;
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    writeFileSync(join(root, "index.html"), "<h1>Review</h1>");
    const flags = { kind: "html", root, key: "stable", remote: "https://example.invalid/project" };
    await expect(docCommand(client, ["doc", "create"], flags)).rejects.toThrow("Lost response");
    expect(requests[1].input.expected_seq).toBe(0);
    expect(error.mock.calls[0][0]).toContain(JSON.stringify(requests[1].input.operation_key));
    expect(error.mock.calls[0][0]).toContain('"doc_id":"doc_fixture"');
    expect(requests[0].input.operation_key).not.toBe(requests[1].input.operation_key);
    await expect(docCommand(client, ["doc", "create"], flags)).rejects.toThrow("Lost response");
    expect(requests.slice(2)).toEqual(requests.slice(0, 2));
  } finally {
    error.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only an explicit --resolve posts the summary and resolution in one call", async () => {
  const requests: unknown[] = [];
  const client = {
    call: async (name: string, input: { input: { resolve?: boolean } }) => {
      requests.push({ name, ...input });
      return { id: "reply", threadId: "thread", threadResolved: input.input.resolve };
    },
  } as unknown as Client;
  const output = spyOn(console, "log").mockImplementation(() => {});
  const command = ["doc", "comment", "thread"];
  const body = "Moved the legend below the chart.";
  try {
    await expect(docCommand(client, command, { body: " ", resolve: true })).rejects.toThrow(
      "summary",
    );
    await docCommand(client, command, { key: "fixed", body, resolve: true });
    await docCommand(client, command, { key: "open", body });
    expect(requests).toEqual([
      {
        name: "doc_comments_add",
        thread_id: "thread",
        operation_key: "fixed",
        input: { body, resolve: true },
      },
      { name: "doc_comments_add", thread_id: "thread", operation_key: "open", input: { body } },
    ]);
    expect(output.mock.calls).toEqual([["reply on thread · thread resolved"], ["reply on thread"]]);
  } finally {
    output.mockRestore();
  }
});

test("targeted reply failures retain the original publication and anchor guards", async () => {
  const calls: Record<string, unknown>[] = [];
  const client = {
    operator: { operator_kind: "user" },
    request: async () => Response.json({ id: "thread", docId: "doc", anchor: { revision: 7 } }),
    call: async (name: string, input: Record<string, unknown>) => {
      if (name === "docs_get") return { versions: [{ seq: 3 }] };
      calls.push(input);
      throw new Error("Lost reply response");
    },
  } as unknown as Client;
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      docCommand(client, ["doc", "comment", "thread"], {
        key: "reply-key",
        body: "Fixed",
        file: "a.txt",
        view: "source",
        version: "3",
      }),
    ).rejects.toThrow("Lost reply");
    expect(calls[0]).toMatchObject({
      operation_key: "reply-key",
      input: { reanchor: { expectedSeq: 3, expectedAnchorRevision: 7 } },
    });
    expect(error.mock.calls[0][0]).toContain(
      '"key":"reply-key","expectedSeq":3,"expectedAnchorRevision":7',
    );
  } finally {
    error.mockRestore();
  }
});

test("an agent acknowledges its batch only after successful output", async () => {
  const calls: string[] = [];
  let outputFails = true;
  const client = {
    operator: { operator_kind: "agent", session_id: "fixture" },
    call: async (name: string) => {
      calls.push(name);
      if (name === "doc_comments_fetch") return { text: "History", attachments: [], itemCount: 1 };
      if (name === "docs_batch_fetch")
        return { text: "Pending review", attachments: [], itemCount: 1, batch_id: "fixture-batch" };
    },
  } as unknown as Client;
  const output = spyOn(process.stdout, "write").mockImplementation(((
    _bytes: unknown,
    callback: (error?: Error) => void,
  ) => {
    callback(outputFails ? new Error("EPIPE") : undefined);
    return true;
  }) as typeof process.stdout.write);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(docCommand(client, ["doc", "comments", "doc"], {})).rejects.toThrow("EPIPE");
    expect(calls).toEqual(["docs_batch_fetch"]);
    outputFails = false;
    await docCommand(client, ["doc", "comments", "doc"], {});
    expect(calls).toEqual(["docs_batch_fetch", "docs_batch_fetch", "docs_batch_ack"]);
    expect(output.mock.calls.at(-1)?.[0]).toContain("one sentence summarizing the change");
    expect(output.mock.calls.at(-1)?.[0]).toContain("--resolve");
    calls.length = 0;
    await docCommand(client, ["doc", "comments", "doc"], { all: true });
    expect(calls).toEqual(["doc_comments_fetch"]);
    expect(output.mock.calls.at(-1)?.[0]).toBe("History\n");
  } finally {
    output.mockRestore();
    error.mockRestore();
  }
});

test("a sessionless watch fetches and acknowledges its batch as the same watcher", async () => {
  const sent: Record<string, unknown>[] = [];
  let result = '{"result":"comments","batchId":"batch_watch"}';
  const client = {
    operator: { operator_kind: "agent", agent_type: "fixture" },
    request: async (path: string, body: Record<string, unknown>) => {
      sent.push({ path, ...body });
      return new Response(`event: result\ndata: ${result}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
    call: async (name: string, input: Record<string, unknown>) => {
      sent.push({ name, ...input });
      return name === "docs_batch_fetch"
        ? { batch_id: "batch_watch", text: "Batch", itemCount: 1, attachments: [] }
        : {};
    },
  } as unknown as Client;
  const prior = process.exitCode;
  const output = spyOn(process.stdout, "write").mockImplementation(((
    _bytes: unknown,
    callback: (error?: Error) => void,
  ) => {
    callback();
    return true;
  }) as typeof process.stdout.write);
  try {
    await docCommand(client, ["doc", "watch", "doc"], { timeout: "1" });
    expect(process.exitCode).toBe(10);
    const watcher = { operator_kind: "user", watcher_pid: process.pid };
    expect(sent).toEqual([
      expect.objectContaining({ path: "/api/docs/doc/watch", ...watcher }),
      expect.objectContaining({ name: "docs_batch_fetch", batch_id: "batch_watch", ...watcher }),
      expect.objectContaining({ name: "docs_batch_ack", batch_id: "batch_watch", ...watcher }),
    ]);
    sent.length = 0;
    await docCommand(client, ["doc", "watch", "doc"], { name: "reviewer-2" });
    expect(sent[0]).toMatchObject({ watcher_pid: process.pid, watcher_name: "reviewer-2" });
    expect(sent.at(-1)).toMatchObject({ name: "docs_batch_ack", watcher_name: "reviewer-2" });
    sent.length = 0;
    for (const name of ["", "-lead", "a b", "x".repeat(65)])
      await expect(docCommand(client, ["doc", "watch", "doc"], { name })).rejects.toThrow("--name");
    const session = { ...client, operator: { operator_kind: "agent", session_id: "s1" } } as Client;
    await expect(
      docCommand(session, ["doc", "watch", "doc"], { name: "reviewer" }),
    ).rejects.toThrow("--name applies only");
    expect(sent).toEqual([]);
    result = '{"result":"comments"}';
    await expect(docCommand(client, ["doc", "watch", "doc"], { timeout: "1" })).rejects.toThrow(
      "discussion batch",
    );
  } finally {
    output.mockRestore();
    process.exitCode = prior ?? 0;
  }
});
