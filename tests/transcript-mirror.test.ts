import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, Principal } from "../shared/contracts.ts";
import { transcriptFile } from "../shared/transcript-files.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

const session = "11111111-2222-4333-8444-555555555555",
  other = "99999999-2222-4333-8444-555555555555",
  log = `projects/-work-project/${session}.jsonl`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "allgather-transcripts-test-")),
    db = openDatabase(":memory:"),
    changes: string[][] = [],
    w = new Workspace(db, undefined, (...topics) => changes.push(topics), { dataDir: root }),
    origin = "http://127.0.0.1:4390",
    app = createApp(w, new Auth(db, origin), new Updates()),
    owner = fixtureOwner(w);
  const machines = ["First", "Second"].map((name) => {
    const machine = w.execute(
        "machines_create",
        { name, operation_key: randomUUID() },
        owner,
      ) as Machine,
      credential = w.executions.issueCredential(machine.id, "Test");
    w.run(
      "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
      credential.id,
      machine.id,
    );
    return { id: machine.id, key: credential.access_key, credential: credential.id };
  });
  const request = (
    method: "GET" | "PUT",
    path: string,
    options: { key?: string; body?: Uint8Array | string; headers?: Record<string, string> } = {},
  ) =>
    app.request(`${origin}/api/tower/transcripts/${path}`, {
      method,
      headers: {
        ...(options.key === ""
          ? {}
          : { authorization: `Bearer ${options.key ?? machines[0]!.key}` }),
        ...options.headers,
      },
      ...(options.body === undefined
        ? {}
        : {
            body: typeof options.body === "string" ? options.body : Uint8Array.from(options.body),
          }),
    });
  const put = (path: string, query: string, body: Uint8Array | string, key?: string) =>
    request("PUT", `${path}?${query}`, { key, body });
  const stored = (machine: number, harness: string, path: string) =>
    join(root, "transcripts", machines[machine]!.id, harness, path);
  return {
    w,
    app,
    changes,
    owner,
    machines,
    request,
    put,
    stored,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("path rules admit only session files of the supported harnesses", () => {
  expect(transcriptFile("claude-code", log)).toEqual({ session, kind: "log" });
  expect(
    transcriptFile("claude-code", `projects/-work/${session}/subagents/agent-a1.meta.json`),
  ).toEqual({ session, kind: "state" });
  expect(
    transcriptFile("claude-code", `projects/-work/${session}/tool-results/toolu_1.txt`),
  ).toEqual({ session, kind: "log" });
  expect(
    transcriptFile("codex", `sessions/2026/12/10/rollout-2026-12-10T08-48-12-${session}.jsonl`),
  ).toEqual({ session, kind: "log" });
  expect(
    transcriptFile("antigravity", `brain/${session}/.system_generated/logs/transcript_full.jsonl`),
  ).toEqual({ session, kind: "log" });
  for (const [harness, path] of [
    ["claude-code", "projects/-work/memory/MEMORY.md"],
    ["claude-code", `projects/-work/${session}/../${other}.jsonl`],
    ["claude-code", `projects/../${session}.jsonl`],
    ["claude-code", `/projects/-work/${session}.jsonl`],
    ["claude-code", "settings.json"],
    ["codex", `sessions/2026/12/10/${session}.jsonl`],
    ["antigravity", `brain/${session}/scratch/video.mkv`],
    ["antigravity", `brain/${session}/.system_generated/logs/chunks/transcript/00000000.jsonl`],
    ["antigravity", `conversations/${session}.db`],
    ["pi", `sessions/-work/${session}.jsonl`],
  ] as const)
    expect(transcriptFile(harness, path)).toBeNull();
});

test("uploads append by offset, tolerate replays and report the stored length", async () => {
  const f = setup();
  try {
    expect(f.w.db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(await (await f.put(`claude-code/${log}`, "offset=0", "one\ntwo\n")).json()).toEqual({
      generation: 0,
      offset: 8,
    });
    expect(await (await f.put(`claude-code/${log}`, "offset=8", "three\n")).json()).toEqual({
      generation: 0,
      offset: 14,
    });
    expect(
      await (await f.put(`claude-code/${log}`, "offset=4", "two\nthree\nfour\n")).json(),
    ).toEqual({ generation: 0, offset: 19 });
    expect(await (await f.put(`claude-code/${log}`, "offset=0", "one\n")).json()).toEqual({
      generation: 0,
      offset: 19,
    });
    expect(readFileSync(f.stored(0, "claude-code", log), "utf8")).toBe("one\ntwo\nthree\nfour\n");
    const gap = await f.put(`claude-code/${log}`, "offset=40", "late\n");
    expect(gap.status).toBe(409);
    expect((await gap.json()).error).toMatchObject({
      code: "transcript_offset",
      details: { generation: 0, offset: 19 },
    });
    const sub = `projects/-work-project/${session}/subagents/agent-a1.jsonl`;
    await f.put(`claude-code/${sub}`, "offset=0", "child\n");
    const status = await (
      await f.request("GET", `claude-code?session=${session}&session=${other}`)
    ).json();
    expect(status.sessions[1]).toEqual({ session: other, files: [] });
    expect(status.sessions[0].files).toMatchObject([
      {
        path: log,
        kind: "log",
        generation: 0,
        length: 19,
        sha256: createHash("sha256").update("one\ntwo\nthree\nfour\n").digest("hex"),
        deleted: false,
      },
      { path: sub, kind: "log", generation: 0, length: 6 },
    ]);
    const rows = f.w.all<{ session_id: string }>(
      "SELECT DISTINCT session_id FROM transcript_files",
    );
    expect(rows).toHaveLength(1);
    expect(f.w.sessions.get(rows[0]!.session_id)).toMatchObject({
      agent_type: "claude-code",
      native_session_id: session,
    });
  } finally {
    f.close();
  }
});

test("a changed prefix is refused until a new generation replaces the stored copy", async () => {
  const f = setup();
  try {
    await f.put(`claude-code/${log}`, "offset=0", "original\n");
    const conflict = await f.put(`claude-code/${log}`, "offset=0", "rewritten and longer\n");
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toMatchObject({
      code: "transcript_conflict",
      details: { generation: 0, offset: 9 },
    });
    expect((await f.put(`claude-code/${log}`, "generation=1&offset=5", "late")).status).toBe(409);
    expect(
      await (await f.put(`claude-code/${log}`, "generation=1&offset=0", "rewritten\n")).json(),
    ).toEqual({ generation: 1, offset: 10 });
    expect(readFileSync(f.stored(0, "claude-code", log), "utf8")).toBe("rewritten\n");
    expect(readFileSync(f.stored(0, "claude-code", `.replaced/0/${log}`), "utf8")).toBe(
      "original\n",
    );
    const stale = await f.put(`claude-code/${log}`, "generation=0&offset=9", "more\n");
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatchObject({
      code: "transcript_generation",
      details: { generation: 1, offset: 10 },
    });
    const status = await (await f.request("GET", `claude-code?session=${session}`)).json();
    expect(status.sessions[0].files).toMatchObject([{ path: log, generation: 1, length: 10 }]);
    const rows = f.w.all<{ machine_id: string; harness: string; path: string; generation: number }>(
      "SELECT machine_id,harness,path,generation FROM transcript_files ORDER BY generation",
    );
    expect(rows.map((row) => readFileSync(f.w.mirror!.locate(row), "utf8"))).toEqual([
      "original\n",
      "rewritten\n",
    ]);
  } finally {
    f.close();
  }
});

test("state files are replaced whole and logs cannot be", async () => {
  const f = setup();
  try {
    const meta = `projects/-work-project/${session}/subagents/agent-a1.meta.json`;
    expect(
      await (await f.put(`claude-code/${meta}`, "replace=1", '{"state":"running"}')).json(),
    ).toEqual({ generation: 0, offset: 19 });
    expect(
      await (await f.put(`claude-code/${meta}`, "replace=1", '{"state":"done"}')).json(),
    ).toEqual({ generation: 0, offset: 16 });
    expect(readFileSync(f.stored(0, "claude-code", meta), "utf8")).toBe('{"state":"done"}');
    const status = await (await f.request("GET", `claude-code?session=${session}`)).json();
    expect(status.sessions[0].files).toMatchObject([
      {
        path: meta,
        kind: "state",
        length: 16,
        sha256: createHash("sha256").update('{"state":"done"}').digest("hex"),
      },
    ]);
    expect((await f.put(`claude-code/${meta}`, "offset=0", "{}")).status).toBe(400);
    expect((await f.put(`claude-code/${log}`, "replace=1", "{}")).status).toBe(400);
    expect(
      (await f.put(`claude-code/${meta}`, "replace=1", new Uint8Array(1024 * 1024 + 1))).status,
    ).toBe(413);
  } finally {
    f.close();
  }
});

test("compressed chunks are decoded within the size limit", async () => {
  const f = setup();
  try {
    const text = "line\n".repeat(1000);
    const sent = await f.request("PUT", `claude-code/${log}?offset=0`, {
      body: Bun.zstdCompressSync(Buffer.from(text)),
      headers: { "content-encoding": "zstd", "x-source-mtime": "1796900000000" },
    });
    expect(await sent.json()).toEqual({ generation: 0, offset: 5000 });
    expect(readFileSync(f.stored(0, "claude-code", log), "utf8")).toBe(text);
    const status = await (await f.request("GET", `claude-code?session=${session}`)).json();
    expect(status.sessions[0].files[0]).toMatchObject({
      source_mtime: 1796900000000,
      sha256: createHash("sha256").update(text.slice(0, 4096)).digest("hex"),
    });
    for (const body of [
      Buffer.from("not zstd"),
      Bun.zstdCompressSync(Buffer.alloc(16 * 1024 * 1024 + 1)),
    ])
      expect(
        (
          await f.request("PUT", `claude-code/${log}?offset=5000`, {
            body,
            headers: { "content-encoding": "zstd" },
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await f.request("PUT", `claude-code/${log}?offset=5000`, {
          body: "x",
          headers: { "content-encoding": "gzip" },
        })
      ).status,
    ).toBe(415);
    expect(readFileSync(f.stored(0, "claude-code", log), "utf8")).toBe(text);
  } finally {
    f.close();
  }
});

test("only a connected machine credential may sync, and only its own files", async () => {
  const f = setup();
  try {
    await f.put(`claude-code/${log}`, "offset=0", "first machine\n");
    expect((await f.request("GET", `claude-code?session=${session}`, { key: "" })).status).toBe(
      401,
    );
    expect(
      (await f.request("GET", `claude-code?session=${session}`, { key: "wrong" })).status,
    ).toBe(401);
    expect((await f.request("GET", `pi?session=${session}`)).status).toBe(404);
    expect((await f.request("GET", "claude-code")).status).toBe(400);
    expect((await f.request("GET", "claude-code?session=../x")).status).toBe(400);
    const asked = (sessions: unknown, key = f.machines[0]!.key) =>
      f.app.request("http://127.0.0.1:4390/api/tower/transcripts/claude-code/status", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ sessions }),
      });
    expect((await (await asked([session, other])).json()).sessions).toMatchObject([
      { session, files: [{ path: log, length: 14 }] },
      { session: other, files: [] },
    ]);
    for (const invalid of [[], [session, session], ["../x"], "text", [7]])
      expect((await asked(invalid)).status).toBe(400);
    expect((await asked([session], "wrong")).status).toBe(401);
    for (const path of [
      "claude-code/projects/-work/memory/MEMORY.md",
      `claude-code/projects/-work/${session}/..%2F${other}.jsonl`,
      `claude-code/projects/-work/${session}/..%2F..%2F..%2F..%2Fescape.jsonl`,
      `antigravity/brain/${session}/scratch/notes.md`,
    ])
      expect((await f.put(path, "offset=0", "x")).status).toBe(400);
    expect((await f.put(`claude-code/${log}`, "offset=x", "x")).status).toBe(400);
    expect((await f.put(`claude-code/${log}`, "offset=0&replace=1", "x")).status).toBe(400);

    const second = f.machines[1]!;
    expect(
      (await (await f.request("GET", `claude-code?session=${session}`, { key: second.key })).json())
        .sessions[0].files,
    ).toEqual([]);
    expect(
      await (await f.put(`claude-code/${log}`, "offset=0", "second machine\n", second.key)).json(),
    ).toEqual({ generation: 0, offset: 15 });
    expect(readFileSync(f.stored(0, "claude-code", log), "utf8")).toBe("first machine\n");
    expect(readFileSync(f.stored(1, "claude-code", log), "utf8")).toBe("second machine\n");

    f.w.run("UPDATE machines SET connected=0 WHERE id=?", second.id);
    const offline = await f.put(`claude-code/${log}`, "offset=15", "more\n", second.key);
    expect(offline.status).toBe(409);
    expect((await offline.json()).error.code).toBe("machine_offline");
    f.w.run(
      "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
      f.w.executions.issueCredential(second.id, "Newer").id,
      second.id,
    );
    expect((await f.put(`claude-code/${log}`, "offset=15", "more\n", second.key)).status).toBe(409);
    f.w.executions.revokeCredential(f.machines[0]!.credential);
    expect((await f.put(`claude-code/${log}`, "offset=14", "more\n")).status).toBe(401);
    expect(existsSync(f.stored(0, "claude-code", "projects/-work/memory/MEMORY.md"))).toBe(false);
    expect(existsSync(f.stored(0, "claude-code", `projects/-work/${other}.jsonl`))).toBe(false);
    expect(existsSync(join(f.stored(0, "claude-code", ""), "..", "escape.jsonl"))).toBe(false);
  } finally {
    f.close();
  }
});

test("a synced session joins an observed one and is gated by every uploading machine", async () => {
  const f = setup();
  try {
    f.w.sessions.observe(f.machines[0]!.id, "tower-1", {
      harness: "codex",
      native_session_id: session,
      display_name: "Observed",
    });
    const observed = f.w.one<{ session_id: string }>(
      "SELECT session_id FROM session_tower_links WHERE tower_id='tower-1'",
    )!.session_id;
    const rollout = `sessions/2026/12/10/rollout-2026-12-10T08-48-12-${session}.jsonl`;
    await f.put(`codex/${rollout}`, "offset=0", "{}\n", f.machines[1]!.key);
    expect(
      f.w
        .all<{ session_id: string }>("SELECT session_id FROM transcript_files")
        .map((row) => row.session_id),
    ).toEqual([observed]);
    const historical = `sessions/2026/12/09/rollout-2026-12-09T08-48-12-${other}.jsonl`;
    await f.put(`codex/${historical}`, "offset=0", "{}\n", f.machines[1]!.key);
    const created = f.w.one<{ session_id: string }>(
      "SELECT session_id FROM transcript_files WHERE native_session_id=?",
      other,
    )!.session_id;
    const client = (machine_ids: string[]): Principal => ({
      ...f.owner,
      kind: "client",
      resources: { project_ids: "*", machine_ids, unassigned: true },
    });
    const visible = (machine_ids: string[], id: string) =>
      f.w.access.run(client(machine_ids), () => f.w.access.session(id));
    expect(visible([f.machines[0]!.id], observed)).toBe(false);
    expect(visible([f.machines[0]!.id, f.machines[1]!.id], observed)).toBe(true);
    expect(visible([f.machines[0]!.id], created)).toBe(false);
    expect(visible([f.machines[1]!.id], created)).toBe(true);
  } finally {
    f.close();
  }
});

test("owner deletion removes a session's mirrored files and stops their sync", async () => {
  const f = setup();
  try {
    f.w.transcriptIndex!.start();
    const side = `projects/-work-project/${session}/tool-results/out.txt`,
      later = `projects/-work-project/${session}/subagents/agent-late.jsonl`,
      record = `${JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "forgettable words" } })}\n`;
    await f.put(`claude-code/${log}`, "offset=0", "{}\n");
    await f.put(`claude-code/${log}`, "generation=1&offset=0", record);
    await f.put(`claude-code/${side}`, "offset=0", "forgettable output");
    await f.w.transcriptIndex!.flush();
    const target = f.w.one<{ session_id: string }>(
        "SELECT session_id FROM transcript_files LIMIT 1",
      )!.session_id,
      matches = () =>
        (
          f.w.execute("transcripts_search", { query: "forgettable" }, f.owner) as {
            items: unknown[];
          }
        ).items.length;
    expect(matches()).toBe(2);
    const preview = (await f.w.dispatch(
      "transcript_delete_preview",
      { target_session_id: target },
      f.owner,
    )) as {
      through_sequence: number;
      through_asset_sequence: number;
      through_mirror_created_at: string;
    };
    expect(preview).toMatchObject({ mirrored_files: 3, mirrored_bytes: record.length + 3 + 18 });
    await Bun.sleep(5);
    await f.put(`claude-code/${later}`, "offset=0", "{}\n");
    expect(
      await f.w.dispatch(
        "transcript_delete",
        {
          target_session_id: target,
          through_sequence: preview.through_sequence,
          through_asset_sequence: preview.through_asset_sequence,
          through_mirror_created_at: preview.through_mirror_created_at,
          operation_key: randomUUID(),
        },
        f.owner,
      ),
    ).toMatchObject({ deleted_mirrored_files: 3 });
    for (const path of [log, `.replaced/0/${log}`, side])
      expect(existsSync(f.stored(0, "claude-code", path))).toBe(false);
    expect(existsSync(f.stored(0, "claude-code", later))).toBe(true);
    const status = await (await f.request("GET", `claude-code?session=${session}`)).json();
    expect(
      status.sessions[0].files.map((file: { path: string; deleted: boolean }) => [
        file.path,
        file.deleted,
      ]),
    ).toEqual([
      [log, true],
      [later, false],
      [side, true],
    ]);
    const refused = await f.put(`claude-code/${log}`, "generation=1&offset=0", record);
    expect(refused.status).toBe(410);
    expect((await refused.json()).error.code).toBe("transcript_deleted");
    expect((await f.put(`claude-code/${log}`, "generation=2&offset=0", record)).status).toBe(410);
    await f.w.transcriptIndex!.flush();
    expect(matches()).toBe(0);
  } finally {
    f.w.transcriptIndex!.stop();
    f.close();
  }
});

test("files lost from disk are reported empty so Tower uploads them again", async () => {
  const f = setup();
  try {
    await f.put(`claude-code/${log}`, "offset=0", "one\ntwo\n");
    rmSync(f.stored(0, "claude-code", log));
    f.w.mirror!.start();
    const status = await (await f.request("GET", `claude-code?session=${session}`)).json();
    expect(status.sessions[0].files).toMatchObject([{ path: log, length: 0, sha256: null }]);
    const gap = await f.put(`claude-code/${log}`, "offset=8", "three\n");
    expect((await gap.json()).error.details).toEqual({ generation: 0, offset: 0 });
    expect(await (await f.put(`claude-code/${log}`, "offset=0", "one\ntwo\n")).json()).toEqual({
      generation: 0,
      offset: 8,
    });
  } finally {
    f.close();
  }
});

test("a settled log gets a hash of all its bytes and state files get one at once", async () => {
  const f = setup();
  try {
    f.w.transcriptIndex!.start();
    const meta = `projects/-work-project/${session}/subagents/agent-a1.meta.json`,
      files = async () =>
        (await (await f.request("GET", `claude-code?session=${session}`)).json()).sessions[0]
          .files as {
          path: string;
          length: number;
          sha256: string;
          content_sha256: string | null;
          content_length: number;
        }[],
      whole = (text: string) => createHash("sha256").update(text).digest("hex"),
      first = "x".repeat(5000);
    await f.put(`claude-code/${log}`, "offset=0", first);
    await f.put(`claude-code/${meta}`, "replace=1", '{"state":"done"}');
    expect(await files()).toMatchObject([
      { path: log, length: 5000, content_sha256: null, content_length: 0 },
      { path: meta, content_sha256: whole('{"state":"done"}'), content_length: 16 },
    ]);
    await f.w.transcriptIndex!.flush();
    expect((await files())[0]).toMatchObject({
      sha256: whole(first.slice(0, 4096)),
      content_sha256: whole(first),
      content_length: 5000,
    });
    await f.put(`claude-code/${log}`, "offset=5000", "tail");
    expect((await files())[0]).toMatchObject({
      length: 5004,
      content_sha256: whole(first),
      content_length: 5000,
    });
    await f.w.transcriptIndex!.flush();
    expect((await files())[0]).toMatchObject({
      content_sha256: whole(`${first}tail`),
      content_length: 5004,
    });
    f.w.transcriptIndex!.stop();
    await f.put(`claude-code/${log}`, "offset=5004", "more");
    f.w.transcriptIndex!.start();
    await f.w.transcriptIndex!.flush();
    expect((await files())[0]).toMatchObject({
      content_sha256: whole(`${first}tailmore`),
      content_length: 5008,
    });
  } finally {
    f.w.transcriptIndex!.stop();
    f.close();
  }
});

test("a connected machine reports sync health that appears on its record", async () => {
  const f = setup();
  try {
    const origin = "http://127.0.0.1:4390",
      report = (body: unknown, key = f.machines[0]!.key) =>
        f.app.request(`${origin}/api/tower/health`, {
          method: "PUT",
          headers: { authorization: `Bearer ${key}` },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
      machine = () =>
        (f.w.execute("machines_get", { machine_id: f.machines[0]!.id }, f.owner) as Machine)
          .transcript_sync,
      transcripts = {
        state: "syncing",
        tracked_files: 12,
        pending_files: 2,
        pending_bytes: 4096,
        skipped_files: 0,
        deleted_files: 1,
        last_upload_at: 1796900000000,
        last_verified_at: null,
        issues: [
          {
            kind: "content_mismatch",
            harness: "claude-code",
            path: log,
            detected_at: 1796900000000,
            detail: "Local bytes differ from the uploaded copy",
          },
        ],
      };
    expect(machine()).toBeNull();
    await f.put(`claude-code/${log}`, "offset=0", "one\n");
    expect(machine()).toMatchObject({ files: 1, bytes: 4, report: null });
    f.changes.length = 0;
    expect((await report({ reported_at: 1796900001000, transcripts })).status).toBe(200);
    expect(machine()).toMatchObject({ files: 1, report: transcripts });
    expect(f.changes.flat()).toContain("machines");
    f.changes.length = 0;
    expect((await report({ reported_at: 1796900002000, transcripts })).status).toBe(200);
    expect(f.changes.flat()).not.toContain("machines");
    for (const invalid of [
      "not json",
      { reported_at: 1, transcripts: { ...transcripts, extra: true } },
      { reported_at: 1, transcripts: { ...transcripts, issues: [{ kind: "Bad Kind" }] } },
      { transcripts },
    ])
      expect((await report(invalid)).status).toBe(400);
    expect((await report({ reported_at: 1, transcripts }, "wrong")).status).toBe(401);
    f.w.run("UPDATE machines SET connected=0 WHERE id=?", f.machines[0]!.id);
    expect((await report({ reported_at: 1, transcripts })).status).toBe(409);
    expect(
      (f.w.execute("machines_get", { machine_id: f.machines[1]!.id }, f.owner) as Machine)
        .transcript_sync,
    ).toBeNull();
  } finally {
    f.close();
  }
});
