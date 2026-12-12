import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase } from "../server/storage.ts";
import type { TranscriptEntryRow } from "../server/transcript-decode.ts";
import { type DecodeContext, transcriptDecoder } from "../server/transcript-decoders.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Operation, Principal, Project, Repository } from "../shared/contracts.ts";
import {
  TRANSCRIPT_ENTRY_TEXT_MAX,
  type TranscriptEntryDetail,
  type TranscriptEntryPage,
  type TranscriptSearchPage,
} from "../shared/transcript-entries.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

const session = "11111111-2222-4333-8444-555555555555",
  claudeLog = `projects/-work-project/${session}.jsonl`,
  lines = (...records: unknown[]) =>
    records.map((record) => `${JSON.stringify(record)}\n`).join("");

function decodeAll(harness: string, path: string, records: Record<string, unknown>[]) {
  const decoder = transcriptDecoder(harness, path);
  if (decoder?.form !== "lines") throw new Error("No line decoder");
  const context: DecodeContext = {};
  return { entries: records.flatMap((record) => decoder.decode(record, context)), context };
}

const claudeRecords = [
  { type: "permission-mode", permissionMode: "auto", sessionId: session },
  {
    type: "user",
    uuid: "u1",
    promptId: "p1",
    timestamp: "2026-12-10T15:16:06.032Z",
    cwd: "/work/project",
    message: { role: "user", content: "Find the flaky checkout test" },
  },
  { type: "ai-title", aiTitle: "Flaky checkout test", sessionId: session },
  {
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-12-10T15:16:08.000Z",
    message: {
      id: "msg_1",
      model: "claude-opus-5-5",
      stop_reason: "tool_use",
      usage: { input_tokens: 2, cache_read_input_tokens: 100, output_tokens: 30 },
      content: [
        { type: "thinking", thinking: "Search the tests first" },
        { type: "text", text: "Looking for the test." },
        { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "rg checkout tests" } },
      ],
    },
  },
  {
    type: "user",
    uuid: "u2",
    timestamp: "2026-12-10T15:16:09.000Z",
    toolUseResult: {
      persistedOutputPath: "/somewhere/tool-results/abc123.txt",
      persistedOutputSize: 90000,
    },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          is_error: true,
          content: "ripgrep exploded",
        },
      ],
    },
  },
  {
    type: "system",
    subtype: "compact_boundary",
    uuid: "s1",
    content: "Conversation compacted",
    timestamp: "2026-12-10T16:00:00.000Z",
    compactMetadata: { trigger: "manual", preTokens: 150000 },
  },
  {
    type: "user",
    uuid: "u3",
    isCompactSummary: true,
    timestamp: "2026-12-10T16:00:01.000Z",
    message: { role: "user", content: "Summary of the earlier conversation" },
  },
];

test("the Claude Code decoder keeps every record and pairs tool results with their calls", () => {
  const { entries, context } = decodeAll("claude-code", claudeLog, claudeRecords);
  expect(entries.map((entry) => entry.kind)).toEqual([
    "other",
    "user_message",
    "other",
    "thinking",
    "agent_message",
    "tool_call",
    "tool_result",
    "compaction",
    "summary",
  ]);
  expect(context).toMatchObject({
    cwd: "/work/project",
    title: "Flaky checkout test",
    prompt: "Find the flaky checkout test",
  });
  expect(entries[3]).toMatchObject({
    model: "claude-opus-5-5",
    input_tokens: 102,
    output_tokens: 30,
    at: "2026-12-10T15:16:08.000Z",
  });
  expect(entries[5]).toMatchObject({
    tool_name: "Bash",
    tool_call_id: "toolu_1",
    text: '{"command":"rg checkout tests"}',
  });
  expect(entries[6]).toMatchObject({
    tool_name: "Bash",
    tool_call_id: "toolu_1",
    is_error: true,
    text: "ripgrep exploded",
    meta: { output_file: "abc123.txt", output_bytes: 90000 },
  });
  expect(entries[7]).toMatchObject({ meta: { trigger: "manual", tokens_before: 150000 } });
});

test("the Codex decoder indexes the model history and keeps interface items as structure", () => {
  const turn = { turn_id: "turn-1" },
    { entries, context } = decodeAll(
      "codex",
      `sessions/2026/12/10/rollout-2026-12-10T08-48-12-${session}.jsonl`,
      [
        {
          timestamp: "2026-12-01T21:22:33.747Z",
          type: "session_meta",
          payload: { id: session, cwd: "/work/project", cli_version: "0.172.0" },
        },
        {
          timestamp: "2026-12-01T21:22:34.000Z",
          type: "turn_context",
          payload: { turn_id: "turn-1", model: "gpt-6.2-astra", cwd: "/work/project" },
        },
        {
          timestamp: "2026-12-01T21:22:34.100Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
            internal_chat_message_metadata_passthrough: {
              ...turn,
              content_item_kinds: ["agents_md.instructions"],
            },
          },
        },
        {
          timestamp: "2026-12-01T21:22:34.200Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Make the logo square" },
              { type: "input_image", image_url: "data:image/png;base64,AAAAAAAA" },
            ],
            internal_chat_message_metadata_passthrough: {
              ...turn,
              content_item_kinds: ["user.text"],
            },
          },
        },
        {
          timestamp: "2026-12-01T21:22:39.332Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: "call_1",
            name: "exec",
            input: "ls",
            internal_chat_message_metadata_passthrough: turn,
          },
        },
        {
          timestamp: "2026-12-01T21:22:39.468Z",
          type: "event_msg",
          payload: {
            type: "item_completed",
            turn_id: "turn-1",
            item: {
              type: "CommandExecution",
              id: "exec-1",
              command: ["bash", "-c", "ls"],
              exit_code: 2,
              status: "failed",
            },
          },
        },
        {
          timestamp: "2026-12-01T21:22:39.483Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call_1",
            output: [
              { type: "input_text", text: "Script completed" },
              { type: "input_text", text: "logo.svg" },
            ],
          },
        },
        {
          timestamp: "2026-12-01T21:22:40.000Z",
          type: "response_item",
          payload: { type: "reasoning", summary: [], encrypted_content: "opaque" },
        },
        {
          timestamp: "2026-12-01T21:22:41.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "The logo is square now." }],
          },
        },
        {
          timestamp: "2026-12-01T21:22:41.100Z",
          type: "token_usage_record",
          payload: {
            turn_id: "turn-1",
            usage: { input_tokens: 20628, cached_input_tokens: 13696, output_tokens: 162 },
          },
        },
        {
          timestamp: "2026-12-01T21:30:00.000Z",
          type: "compacted",
          payload: { message: "", window_number: 1 },
        },
      ],
    );
  expect(entries.map((entry) => entry.kind)).toEqual([
    "system",
    "other",
    "system",
    "user_message",
    "tool_call",
    "other",
    "tool_result",
    "thinking",
    "agent_message",
    "other",
    "compaction",
  ]);
  expect(context).toMatchObject({ cwd: "/work/project", prompt: "Make the logo square" });
  expect(entries[2]).toMatchObject({ meta: { context: "agents_md.instructions", role: "user" } });
  expect(entries[3]).toMatchObject({
    turn: "turn-1",
    text: "Make the logo square",
    meta: { media: [{ type: "image", media_type: "image/png" }] },
  });
  expect(entries[4]).toMatchObject({
    tool_name: "exec",
    tool_call_id: "call_1",
    text: "ls",
    model: "gpt-6.2-astra",
  });
  expect(entries[5]).toMatchObject({
    is_error: true,
    meta: { item: "CommandExecution", exit_code: 2, command: "ls" },
  });
  expect(entries[5]?.text).toBeUndefined();
  expect(entries[6]).toMatchObject({
    tool_name: "exec",
    tool_call_id: "call_1",
    text: "Script completed\n\nlogo.svg",
  });
  expect(entries[7]).toMatchObject({ text: null, meta: { encrypted: true } });
  expect(entries[9]).toMatchObject({
    input_tokens: 20628,
    output_tokens: 162,
    model: "gpt-6.2-astra",
  });
});

test("the Antigravity decoder pairs each step output with the call that produced it", () => {
  const { entries, context } = decodeAll(
    "antigravity",
    `brain/${session}/.system_generated/logs/transcript_full.jsonl`,
    [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-25T05:01:43Z",
        content: "Check the ingress",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-25T05:01:44Z",
        model: "gemini-4-neon-high",
        input_tokens: 2439,
        cache_read_tokens: 8908,
        output_tokens: 201,
        thinking: "Read both files",
        tool_calls: [
          { name: "read_file", args: { Path: "/etc/a" } },
          { name: "run_command", args: { CommandLine: "ls" } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-25T05:01:45Z",
        content: "contents of a",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-25T05:01:46Z",
        content: "listing",
      },
      {
        step_index: 4,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-11-25T05:02:00Z",
        content: "Summary so far",
      },
    ],
  );
  expect(
    entries.map((entry) => [entry.kind, entry.tool_name ?? null, entry.tool_call_id ?? null]),
  ).toEqual([
    ["user_message", null, null],
    ["thinking", null, null],
    ["tool_call", "read_file", "step-1-call-0"],
    ["tool_call", "run_command", "step-1-call-1"],
    ["tool_result", "read_file", "step-1-call-0"],
    ["tool_result", "run_command", "step-1-call-1"],
    ["compaction", null, null],
  ]);
  expect(entries[1]).toMatchObject({
    model: "gemini-4-neon-high",
    input_tokens: 11347,
    output_tokens: 201,
  });
  expect(entries[0]?.at).toBe("2026-11-25T05:01:43.000Z");
  expect(context.prompt).toBe("Check the ingress");
  expect(
    transcriptDecoder("antigravity", `brain/${session}/.system_generated/logs/transcript.jsonl`),
  ).toBeNull();
  expect(
    transcriptDecoder("antigravity", `brain/${session}/.system_generated/steps/4/output.txt`),
  ).toBeNull();
  expect(
    transcriptDecoder("claude-code", `projects/-work/${session}/subagents/agent-a1.jsonl`)?.name,
  ).toBe("claude-jsonl");
  expect(
    transcriptDecoder("claude-code", `projects/-work/${session}/tool-results/abc.txt`)?.form,
  ).toBe("text");
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "allgather-transcript-index-test-")),
    db = openDatabase(":memory:"),
    changes: string[][] = [],
    w = new Workspace(db, undefined, (...topics) => changes.push(topics), { dataDir: root }),
    origin = "http://127.0.0.1:4391",
    app = createApp(w, new Auth(db, origin), new Updates()),
    owner = fixtureOwner(w),
    machine = w.execute(
      "machines_create",
      { name: "First", operation_key: randomUUID() },
      owner,
    ) as Machine,
    credential = w.executions.issueCredential(machine.id, "Test");
  w.run(
    "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
    credential.id,
    machine.id,
  );
  const put = async (path: string, query: string, body: string, modified?: string) => {
    const response = await app.request(`${origin}/api/tower/transcripts/${path}?${query}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${credential.access_key}`,
        ...(modified ? { "x-source-mtime": String(Date.parse(modified)) } : {}),
      },
      body,
    });
    expect(response.status).toBe(200);
  };
  const index = w.transcriptIndex!;
  return {
    w,
    index,
    put,
    changes,
    machine,
    owner,
    entries: () =>
      index.db.query<TranscriptEntryRow, []>("SELECT * FROM transcript_entries ORDER BY id").all(),
    search: (query: string) =>
      index.db
        .query<{ kind: string }, [string]>(
          "SELECT e.kind FROM transcript_fts f JOIN transcript_entries e ON e.id=f.rowid WHERE transcript_fts MATCH ? ORDER BY e.id",
        )
        .all(query)
        .map((row) => row.kind),
    close() {
      index.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("uploads are decoded as complete lines arrive and become searchable", async () => {
  const f = setup();
  try {
    f.index.start();
    const project = f.w.execute(
        "projects_create",
        { name: "Checkout", operation_key: randomUUID() },
        f.owner,
      ) as Project,
      repository = f.w.execute(
        "repositories_create",
        {
          project_id: project.id,
          name: "Checkout",
          upstream_url: "https://example.invalid/checkout.git",
          sync_enabled: false,
          operation_key: randomUUID(),
        },
        f.owner,
      ) as Repository;
    for (const [id, path] of [
      ["outer", "/work"],
      ["inner", "/work/project"],
      ["sibling", "/work/project-two"],
    ])
      f.w.run(
        "INSERT INTO tower_checkouts(machine_id,checkout_id,repository_id,record,received_at) VALUES(?,?,?,?,?)",
        f.machine.id,
        id,
        id === "inner" ? repository.id : null,
        JSON.stringify({ path }),
        f.w.now(),
      );
    const body = lines(...claudeRecords),
      cut = body.indexOf('"ripgrep') + 4;
    await f.put(`claude-code/${claudeLog}`, "offset=0", body.slice(0, cut));
    await f.index.flush();
    expect(f.entries().map((entry) => entry.kind)).toEqual([
      "other",
      "user_message",
      "other",
      "thinking",
      "agent_message",
      "tool_call",
    ]);
    expect(f.search("ripgrep")).toEqual([]);
    await f.put(`claude-code/${claudeLog}`, `offset=${cut}`, body.slice(cut));
    await f.put(
      `claude-code/projects/-work-project/${session}/tool-results/abc123.txt`,
      "offset=0",
      "the full ripgrep trace",
      "2026-12-10T15:16:09.500Z",
    );
    await f.index.flush();
    const entries = f.entries();
    expect(entries.map((entry) => entry.kind)).toEqual([
      "other",
      "user_message",
      "other",
      "thinking",
      "agent_message",
      "tool_call",
      "tool_result",
      "compaction",
      "summary",
      "tool_result",
    ]);
    expect(entries.slice(3, 6).map((entry) => [entry.line, entry.part])).toEqual([
      [3, 0],
      [3, 1],
      [3, 2],
    ]);
    const call = entries[5]!,
      raw = Buffer.from(body).subarray(call.raw_offset, call.raw_offset + call.raw_length);
    expect(JSON.parse(raw.toString()).uuid).toBe("a1");
    expect(entries[0]).toMatchObject({ at: null, text: null });
    expect(entries[2]).toMatchObject({ at: "2026-12-10T15:16:06.032Z" });
    expect(entries[9]).toMatchObject({ text: "the full ripgrep trace", line: 0, raw_length: 22 });
    expect(f.search("ripgrep")).toEqual(["tool_result", "tool_result"]);
    expect(f.search("tool_name:Bash")).toEqual(["tool_call", "tool_result"]);
    expect(f.search("flaky")).toEqual(["user_message"]);
    const stored = f.w.one<{ session_id: string }>(
      "SELECT session_id FROM transcript_files LIMIT 1",
    )!;
    expect(f.w.sessions.get(stored.session_id)).toMatchObject({
      label: "Flaky checkout test",
      project_ids: [project.id],
      created_at: "2026-12-10T15:16:06.032Z",
      updated_at: "2026-12-10T16:00:01.000Z",
    });
    expect(
      (
        f.w.execute("sessions_search", { machine_id: f.machine.id }, f.owner) as {
          items: { id: string }[];
        }
      ).items.map((item) => item.id),
    ).toEqual([stored.session_id]);
    expect(f.changes.flat()).toContain(`transcript:${stored.session_id}`);
    await f.put(`claude-code/${claudeLog}`, "offset=0", body);
    await f.index.flush();
    expect(f.entries()).toHaveLength(10);
  } finally {
    f.close();
  }
});

test("a replaced file, a stale decoder and long text are each indexed once", async () => {
  const f = setup();
  try {
    const long = "word ".repeat(TRANSCRIPT_ENTRY_TEXT_MAX / 5 + 10);
    await f.put(
      `claude-code/${claudeLog}`,
      "offset=0",
      `${lines({ type: "user", uuid: "u1", message: { role: "user", content: long } })}not json\n${lines({ type: "api-request-blob", hash: "h", message: { role: "user", content: "blobbed words" } })}`,
    );
    f.index.start();
    await f.index.flush();
    let entries = f.entries();
    expect(entries.map((entry) => [entry.kind, JSON.parse(entry.meta ?? "{}")])).toEqual([
      ["user_message", { truncated: long.length }],
      ["other", { invalid: true }],
      ["other", { type: "api-request-blob" }],
    ]);
    expect(entries[0]!.text).toHaveLength(TRANSCRIPT_ENTRY_TEXT_MAX);
    expect(f.search("blobbed")).toEqual([]);

    const writer = new Database(f.index.path);
    writer.exec("UPDATE transcript_decode SET decoder_version=0");
    writer.close();
    f.index.stop();
    f.index.start();
    await f.index.flush();
    expect(f.entries()).toHaveLength(3);
    expect(f.index.db.query("SELECT decoder_version,entries FROM transcript_decode").all()).toEqual(
      [{ decoder_version: 1, entries: 3 }],
    );

    await f.put(
      `claude-code/${claudeLog}`,
      "generation=1&offset=0",
      lines({ type: "user", uuid: "u9", message: { role: "user", content: "rewritten history" } }),
    );
    await f.index.flush();
    entries = f.entries();
    expect(entries.map((entry) => entry.text)).toEqual(["rewritten history"]);
    expect(f.search("word")).toEqual([]);
    expect(f.index.db.query("SELECT COUNT(*) n FROM transcript_decode").get()).toEqual({ n: 1 });
  } finally {
    f.close();
  }
});

test("synced sessions can be read back in order and searched within what a principal may see", async () => {
  const f = setup();
  try {
    f.index.start();
    const body = lines(...claudeRecords),
      subagent = `projects/-work-project/${session}/subagents/agent-a1.jsonl`,
      rollout =
        "sessions/2026/12/11/rollout-2026-12-11T08-48-12-99999999-2222-4333-8444-555555555555.jsonl";
    await f.put(`claude-code/${claudeLog}`, "offset=0", body);
    await f.put(
      `claude-code/${subagent}`,
      "offset=0",
      lines({
        type: "assistant",
        uuid: "sub1",
        isSidechain: true,
        agentId: "a1",
        timestamp: "2026-12-10T15:16:08.500Z",
        message: {
          id: "msg_s",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: "Subagent checked the checkout fixtures" }],
        },
      }),
    );
    await f.put(
      `codex/${rollout}`,
      "offset=0",
      lines({
        timestamp: "2026-12-11T09:00:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "The checkout page renders" }],
        },
      }),
    );
    await f.index.flush();
    const read = <T>(name: Operation, input: Record<string, unknown>, principal = f.owner) =>
        f.w.execute(name, input, principal) as T,
      target = f.w.one<{ session_id: string }>(
        "SELECT session_id FROM transcript_files WHERE harness='claude-code' LIMIT 1",
      )!.session_id;

    const page = read<TranscriptEntryPage>("session_transcript_entries", {
      target_session_id: target,
      limit: 4,
      text_limit: 9,
    });
    expect(page.items.map((item) => [item.kind, item.text])).toEqual([
      ["user_message", "Find the "],
      ["thinking", "Search th"],
      ["agent_message", "Looking f"],
      ["tool_call", '{"command'],
    ]);
    expect(page.items[0]).toMatchObject({ text_length: 28, is_error: null });
    expect(page.files.map((file) => [file.path, file.decoded_through === file.length])).toEqual([
      [claudeLog, true],
      [subagent, true],
    ]);
    const rest = read<TranscriptEntryPage>("session_transcript_entries", {
      target_session_id: target,
      cursor: page.next_cursor,
    });
    expect(rest.items.map((item) => item.kind)).toEqual([
      "agent_message",
      "tool_result",
      "compaction",
      "summary",
    ]);
    expect(rest.items[0]).toMatchObject({
      text: "Subagent checked the checkout fixtures",
      meta: { sidechain: true, agent_id: "a1" },
    });
    expect(rest.next_cursor).toBeNull();
    const newest = read<TranscriptEntryPage>("session_transcript_entries", {
      target_session_id: target,
      order: "desc",
      limit: 3,
    });
    expect(newest.items.map((item) => item.kind)).toEqual(["summary", "compaction", "tool_result"]);
    const older = read<TranscriptEntryPage>("session_transcript_entries", {
      target_session_id: target,
      order: "desc",
      cursor: newest.next_cursor,
      kinds: ["agent_message", "other"],
    });
    expect(older.items.map((item) => [item.kind, item.at])).toEqual([
      ["agent_message", "2026-12-10T15:16:08.500Z"],
      ["agent_message", "2026-12-10T15:16:08.000Z"],
      ["other", "2026-12-10T15:16:06.032Z"],
      ["other", null],
    ]);
    expect(() =>
      read("session_transcript_entries", { target_session_id: target, cursor: "nonsense" }),
    ).toThrow();

    const call = page.items[3]!,
      detail = read<TranscriptEntryDetail>("transcripts_entry", { entry_id: call.id, raw: true });
    expect(detail).toMatchObject({
      session_id: target,
      text: '{"command":"rg checkout tests"}',
      file: { path: claudeLog },
    });
    expect(JSON.parse(detail.raw!)).toMatchObject({
      uuid: "a1",
      message: { model: "claude-opus-5-5" },
    });
    expect(
      read<TranscriptEntryDetail>("transcripts_entry", { entry_id: call.id }).raw,
    ).toBeUndefined();
    expect(() => read("transcripts_entry", { entry_id: 99999 })).toThrow(
      "Transcript entry not found",
    );

    const search = (input: Record<string, unknown>, principal = f.owner) =>
      read<TranscriptSearchPage>("transcripts_search", input, principal).items.map((hit) => [
        hit.harness,
        hit.kind,
      ]);
    expect(search({ query: "checkout" })).toHaveLength(4);
    expect(search({ query: "checkout", sort: "recent" })[0]).toEqual(["codex", "agent_message"]);
    expect(search({ query: "checkout", harness: "codex" })).toEqual([["codex", "agent_message"]]);
    expect(search({ query: "checkout", kinds: ["tool_call"] })).toEqual([
      ["claude-code", "tool_call"],
    ]);
    expect(search({ query: "checkout", tool_name: "Bash" })).toEqual([
      ["claude-code", "tool_call"],
    ]);
    expect(search({ query: "checkout", before: "2026-12-10T15:16:07.000Z" })).toEqual([
      ["claude-code", "user_message"],
    ]);
    expect(search({ query: "checkout", after: "2026-12-11T00:00:00.000Z" })).toEqual([
      ["codex", "agent_message"],
    ]);
    expect(search({ query: "checkout", target_session_id: target })).toHaveLength(3);
    expect(search({ query: "checkout", machine_id: f.machine.id })).toHaveLength(4);
    expect(search({ query: "check*  NOT renders" })).toHaveLength(3);
    expect(search({ query: 'rg "checkout tests' })).toEqual([["claude-code", "tool_call"]]);
    expect(search({ query: "nothingmatches" })).toEqual([]);
    const hits = read<TranscriptSearchPage>("transcripts_search", { query: "subagent", limit: 1 });
    expect(hits).toMatchObject({
      items: [
        {
          session_id: target,
          session_label: "Flaky checkout test",
          path: subagent,
          snippet: "Subagent checked the checkout fixtures",
        },
      ],
      next_cursor: null,
    });
    expect(
      read<TranscriptSearchPage>("transcripts_search", { query: "checkout", limit: 3 }).next_cursor,
    ).toBe(3);

    expect(
      read<Record<string, unknown>[]>("session_transcript_sources", { target_session_id: target }),
    ).toMatchObject([
      {
        kind: "native_mirror",
        machine_id: f.machine.id,
        harness: "claude-code",
        files: 2,
        coverage: "complete",
      },
    ]);

    const client = (machine_ids: string[]): Principal => ({
      ...f.owner,
      kind: "client",
      resources: { project_ids: "*", machine_ids, unassigned: true },
    });
    expect(search({ query: "checkout" }, client([f.machine.id]))).toHaveLength(4);
    expect(search({ query: "checkout" }, client([]))).toEqual([]);
    expect(() =>
      read("session_transcript_entries", { target_session_id: target }, client([])),
    ).toThrow();
    expect(() => read("transcripts_entry", { entry_id: call.id }, client([]))).toThrow(
      "Transcript entry not found",
    );
    expect(() =>
      read("transcripts_search", { query: "checkout" }, { ...f.owner, scopes: ["tasks:read"] }),
    ).toThrow("Scope transcripts:read is required");
  } finally {
    f.close();
  }
});
