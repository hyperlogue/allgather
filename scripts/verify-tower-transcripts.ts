import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type Machine, type Operation, operations } from "../shared/contracts.ts";
import type { TranscriptSearchPage } from "../shared/transcript-entries.ts";
import { fixtureLogin } from "./fixture-auth.ts";
import { startServer } from "./fixture-server.ts";
import { stopFixturePool, towerFixture } from "./tower-fixture.ts";

// Actual Tower + Allgather. Every session file, credential and directory is synthetic.
const bundle = towerFixture("ag-transcripts-");
const { root } = bundle,
  home = join(root, "home"),
  config = join(root, "config", "tower");
for (const path of [home, config, join(root, "runtime")])
  mkdirSync(path, { recursive: true, mode: 0o700 });
writeFileSync(
  join(config, "config.toml"),
  '[scan]\nenabled=false\n[allgather]\nscopes=["read"]\n[allgather.transcripts]\nlookback_days=3\nexclude=["~/private"]\n',
  { mode: 0o600 },
);
const env = {
  PATH: process.env.PATH ?? dirname(process.execPath),
  HOME: home,
  XDG_STATE_HOME: join(root, "state"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: join(root, "runtime"),
  TOKIO_WORKER_THREADS: "2",
};
const ids = {
    claude: "11111111-2222-4333-8444-555555555555",
    old: "22222222-2222-4333-8444-555555555555",
    excluded: "33333333-2222-4333-8444-555555555555",
    codex: "99999999-2222-4333-8444-555555555555",
    antigravity: "77777777-2222-4333-8444-555555555555",
    unlisted: "88888888-2222-4333-8444-555555555555",
    late: "66666666-2222-4333-8444-555555555555",
    nowhere: "55555555-2222-4333-8444-555555555555",
  },
  lines = (...records: unknown[]) =>
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  claudeRecord = (id: string, cwd: string, text: string) => ({
    type: "user",
    uuid: id,
    timestamp: new Date().toISOString(),
    cwd,
    message: { role: "user", content: text },
  });
const local: Record<string, [harness: string, directory: string]> = {
  "claude-code": ["claude-code", join(home, ".claude")],
  codex: ["codex", join(home, ".codex")],
  antigravity: ["antigravity", join(home, ".gemini", "antigravity-cli")],
};
function write(harness: string, path: string, body: string | Uint8Array, daysOld = 0) {
  const file = join(local[harness]![1], path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (daysOld) {
    const then = new Date(Date.now() - daysOld * 86400000);
    utimesSync(file, then, then);
  }
  return file;
}
const claudeLog = `projects/-work-harbor/${ids.claude}.jsonl`,
  subagent = `projects/-work-harbor/${ids.claude}/subagents/agent-a1.jsonl`,
  meta = `projects/-work-harbor/${ids.claude}/subagents/agent-a1.meta.json`,
  output = `projects/-work-harbor/${ids.claude}/tool-results/toolu_1.txt`,
  oldLog = `projects/-work-harbor/${ids.old}.jsonl`,
  excludedLog = `projects/-private-notes/${ids.excluded}.jsonl`,
  rollout = `sessions/2026/12/11/rollout-2026-12-11T08-48-12-${ids.codex}.jsonl`,
  brain = `brain/${ids.antigravity}/.system_generated`,
  brainLog = (id: string) => `brain/${id}/.system_generated/logs/transcript_full.jsonl`,
  step = (content: string) =>
    lines({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date().toISOString(),
      content,
    }),
  large = Buffer.alloc(9 * 1024 * 1024, "heron output line\n");
write(
  "claude-code",
  claudeLog,
  lines(claudeRecord("u1", "/work/harbor", "Where is the heron config?")),
);
write(
  "claude-code",
  subagent,
  lines({ ...claudeRecord("s1", "/work/harbor", "Subagent osprey note"), isSidechain: true }),
);
write("claude-code", meta, JSON.stringify({ agentType: "general-purpose" }));
write("claude-code", output, large);
write("claude-code", "projects/-work-harbor/memory/MEMORY.md", "not session data");
write(
  "claude-code",
  oldLog,
  lines(claudeRecord("o1", "/work/harbor", "An old kestrel question")),
  10,
);
write(
  "claude-code",
  excludedLog,
  lines(claudeRecord("x1", join(home, "private", "notes"), "A private petrel question")),
);
write(
  "codex",
  rollout,
  lines(
    {
      timestamp: new Date().toISOString(),
      type: "session_meta",
      payload: { id: ids.codex, cwd: "/work/harbor" },
    },
    {
      timestamp: new Date().toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Renamed osprey to falcon." }],
      },
    },
  ),
);
write("antigravity", brainLog(ids.antigravity), step("Audit the gannet ingress"));
write("antigravity", brainLog(ids.unlisted), step("An unlisted skua question"));
write("antigravity", brainLog(ids.late), step("A late dunlin question"));
write("antigravity", brainLog(ids.nowhere), step("A placeless whimbrel question"));
function summarize(id: string, workspace: string | null) {
  const db = new Database(join(local.antigravity![1], "conversation_summaries.db"));
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',preview text NOT NULL DEFAULT '',
        step_count integer NOT NULL DEFAULT 0,last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,status text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',nesting_depth integer NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL,raw_summary blob)`);
    const now = new Date().toISOString().replace("T", " ").replace("Z", "+00:00");
    db.query(
      "INSERT INTO conversation_summaries(conversation_id,title,last_modified_time,workspace_uris,last_user_input_time) VALUES(?,?,?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET workspace_uris=excluded.workspace_uris,last_modified_time=excluded.last_modified_time",
    ).run(
      id,
      "Synthetic conversation",
      now,
      workspace ? JSON.stringify([`file://${workspace}`]) : "",
      now,
    );
  } finally {
    db.close();
  }
}
summarize(ids.antigravity, "/work/harbor");
summarize(ids.nowhere, null);
write("antigravity", `${brain}/logs/chunks/transcript_full/00000000.jsonl`, "duplicate of the log");
write("antigravity", `brain/${ids.antigravity}/scratch/notes.md`, "working file");

let running: Awaited<ReturnType<typeof startServer>> | undefined,
  cookie = "",
  origin = "",
  machineId = "";
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function until(check: () => boolean | Promise<boolean>, what: string, seconds = 40) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(200);
  }
  throw new Error(`Timed out: ${what}`);
}
async function tower<T>(...args: string[]): Promise<T> {
  const child = Bun.spawn([bundle.cli, "--json", ...args], {
    env,
    cwd: root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`Tower ${args.join(" ")}: ${(err || out).slice(0, 600)}`);
    return out.trim() ? (JSON.parse(out) as T) : (null as T);
  } finally {
    clearTimeout(timer);
  }
}
async function operation<T>(name: Operation, input: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${origin}/api/operations/${name}`, {
    method: "POST",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({
      ...input,
      ...(operations[name].write ? { operation_key: randomUUID() } : {}),
    }),
  });
  const data = (await response.json()) as { result: T; error?: { code: string } };
  assert(response.ok, `${name}: ${data.error?.code ?? response.status}`);
  return data.result;
}
const mirrored = (harness: string, path: string) =>
    join(root, "server", "transcripts", machineId, harness, path),
  same = (harness: string, path: string) => {
    const copy = mirrored(harness, path);
    return (
      existsSync(copy) && readFileSync(copy).equals(readFileSync(join(local[harness]![1], path)))
    );
  },
  found = async (query: string) =>
    (await operation<TranscriptSearchPage>("transcripts_search", { query })).items,
  rows = () =>
    running!.workspace.all<{
      path: string;
      generation: number;
      length: number;
      received_at: string;
      deleted_at: string | null;
    }>(
      "SELECT path,generation,length,received_at,deleted_at FROM transcript_files ORDER BY path,generation",
    );
try {
  running = await startServer({
    dataDir: join(root, "server"),
    port: 0,
    ownerUrl: "http://localhost:0",
    gitSyncSeconds: 0,
  });
  origin = running.settings.ownerUrl;
  cookie = await fixtureLogin(join(root, "server"), origin);
  const invitation = (await (
    await fetch(`${origin}/api/tower/invitations`, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ node_label: "Transcript fixture", scopes: ["read"] }),
    })
  ).json()) as { pairing_code: string };
  await tower("login", origin, invitation.pairing_code, "--read-only");
  machineId = (await operation<Machine[]>("machines_list"))[0]!.id;

  const first: [string, string][] = [
    ["claude-code", claudeLog],
    ["claude-code", subagent],
    ["claude-code", meta],
    ["claude-code", output],
    ["codex", rollout],
    ["antigravity", brainLog(ids.antigravity)],
  ];
  await until(
    () => first.every(([harness, path]) => same(harness, path)),
    "startup upload of recent session files",
  );
  for (const [harness, path] of [
    ["claude-code", "projects/-work-harbor/memory/MEMORY.md"],
    ["claude-code", oldLog],
    ["claude-code", excludedLog],
    ["antigravity", `${brain}/logs/chunks/transcript_full/00000000.jsonl`],
    ["antigravity", `brain/${ids.antigravity}/scratch/notes.md`],
    ["antigravity", brainLog(ids.unlisted)],
    ["antigravity", brainLog(ids.late)],
    ["antigravity", brainLog(ids.nowhere)],
  ] as const)
    assert(!existsSync(mirrored(harness, path)), `${path} must not be uploaded`);
  summarize(ids.late, "/work/harbor");
  await until(
    async () => same("antigravity", brainLog(ids.late)) && (await found("dunlin")).length === 1,
    "upload of an Antigravity session once its summary row appears",
    15,
  );
  assert(
    !existsSync(mirrored("antigravity", brainLog(ids.unlisted))) &&
      (await found("skua")).length === 0,
    "An Antigravity directory with no summary row was uploaded",
  );
  assert(
    !existsSync(mirrored("antigravity", brainLog(ids.nowhere))) &&
      (await found("whimbrel")).length === 0,
    "An Antigravity session with no recorded workspace was uploaded while directories are excluded",
  );
  summarize(ids.nowhere, "/work/harbor");
  await until(
    async () =>
      same("antigravity", brainLog(ids.nowhere)) && (await found("whimbrel")).length === 1,
    "upload of an Antigravity session once its summary names a workspace",
    15,
  );
  await until(
    async () => (await found("osprey")).length === 2,
    "decoded entries from two harnesses",
  );
  assert(
    (await found("heron")).some((hit) => hit.kind === "tool_result" && hit.path === output),
    "The chunked tool output is not searchable",
  );
  assert(
    (await found("petrel")).length === 0 && (await found("kestrel")).length === 0,
    "Excluded or old sessions were indexed",
  );

  appendFileSync(
    join(local["claude-code"]![1], claudeLog),
    lines(claudeRecord("u2", "/work/harbor", "A later fulmar question")),
  );
  await until(
    async () => same("claude-code", claudeLog) && (await found("fulmar")).length === 1,
    "live append",
  );
  const status = await tower<Record<string, unknown>>("transcripts", "status");

  const before = JSON.stringify(rows());
  await tower("daemon", "stop");
  await tower("daemon", "start");
  await until(
    async () => (await operation<Machine>("machines_get", { machine_id: machineId })).connected,
    "Tower reconnect",
  );
  await Bun.sleep(4000);
  assert(JSON.stringify(rows()) === before, "A restart uploaded files again");

  await tower("transcripts", "backfill", "--all");
  await until(
    async () => same("claude-code", oldLog) && (await found("kestrel")).length === 1,
    "backfill of an older session",
  );
  assert(
    !existsSync(mirrored("claude-code", excludedLog)),
    "Backfill uploaded an excluded session",
  );

  const replaced = join(local["codex"]![1], rollout),
    original = readFileSync(replaced);
  rmSync(replaced);
  writeFileSync(
    replaced,
    lines({
      timestamp: new Date().toISOString(),
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "A rewritten shearwater answer." }],
      },
    }),
  );
  await until(
    async () =>
      same("codex", rollout) &&
      (await found("shearwater")).length === 1 &&
      (await found("falcon")).length === 0,
    "replaced file as a new generation",
  );
  assert(
    readFileSync(mirrored("codex", `.replaced/0/${rollout}`)).equals(original),
    "The replaced copy was not kept",
  );

  rmSync(join(root, "server", "transcripts", machineId, "claude-code", subagent));
  running.workspace.mirror!.start();
  await tower("transcripts", "backfill", "--all");
  await until(() => same("claude-code", subagent), "re-upload of a file the server lost");

  type Report = NonNullable<NonNullable<Machine["transcript_sync"]>["report"]>;
  const reported = async () =>
      (await operation<Machine>("machines_get", { machine_id: machineId })).transcript_sync
        ?.report ?? null,
    told = () => tower<Report>("transcripts", "status"),
    agree = (a: Report, b: Report) =>
      (
        [
          "state",
          "tracked_files",
          "pending_files",
          "pending_bytes",
          "skipped_files",
          "deleted_files",
        ] as const
      ).every((key) => a[key] === b[key]) &&
      JSON.stringify(a.issues.map((issue) => [issue.kind, issue.harness, issue.path])) ===
        JSON.stringify(b.issues.map((issue) => [issue.kind, issue.harness, issue.path]));
  await until(async () => {
    const report = await reported();
    return (
      report?.state === "idle" &&
      report.pending_files === 0 &&
      report.tracked_files > 0 &&
      report.last_upload_at !== null &&
      agree(report, await told())
    );
  }, "the machine record to carry Tower's idle report");

  await running.workspace.transcriptIndex!.flush();
  assert(
    running.workspace.one<{ content_length: number }>(
      "SELECT content_length FROM transcript_files WHERE path=? AND generation=0",
      output,
    )!.content_length === large.length,
    "The server did not hash the whole tool output",
  );
  const verifiedRows = JSON.stringify(rows());
  await tower("transcripts", "backfill", "--all");
  await until(
    async () => ((await told()).last_verified_at ?? 0) > 0,
    "verification against the server's content hash",
  );
  assert(JSON.stringify(rows()) === verifiedRows, "A verified file was uploaded again");

  const rewritten = openSync(join(local["claude-code"]![1], output), "r+");
  writeSync(rewritten, "Z", 5 * 1024 * 1024);
  closeSync(rewritten);
  await tower("transcripts", "backfill", "--all");
  await until(
    () =>
      existsSync(mirrored("claude-code", `.replaced/0/${output}`)) && same("claude-code", output),
    "a file rewritten in place as a new generation",
  );
  assert(
    readFileSync(mirrored("claude-code", `.replaced/0/${output}`)).equals(large),
    "The copy from before the rewrite was not kept",
  );
  await until(async () => {
    const report = await reported();
    return (
      report?.pending_files === 0 &&
      report.issues.some(
        (issue) =>
          issue.kind === "content_mismatch" &&
          issue.harness === "claude-code" &&
          issue.path === output,
      ) &&
      agree(report, await told())
    );
  }, "the machine record to list the content mismatch");

  const session = running.workspace.one<{ session_id: string }>(
      "SELECT session_id FROM transcript_files WHERE path=?",
      claudeLog,
    )!.session_id,
    preview = await operation<Record<string, unknown>>("transcript_delete_preview", {
      target_session_id: session,
    });
  await operation("transcript_delete", {
    target_session_id: session,
    through_sequence: preview.through_sequence,
    through_asset_sequence: preview.through_asset_sequence,
    through_mirror_created_at: preview.through_mirror_created_at,
  });
  appendFileSync(
    join(local["claude-code"]![1], claudeLog),
    lines(claudeRecord("u3", "/work/harbor", "A forbidden gadwall question")),
  );
  await Bun.sleep(5000);
  assert(
    !existsSync(mirrored("claude-code", claudeLog)) &&
      (await found("gadwall")).length === 0 &&
      (await found("fulmar")).length === 0,
    "Deleted content came back",
  );
  await until(
    async () => ((await reported())?.deleted_files ?? 0) > 0,
    "the report to count the file the owner deleted",
  );
  console.log(
    `Transcript sync passed with actual Tower and Allgather (synthetic session files): startup upload within the lookback, path and directory exclusions, Antigravity sessions found through its summaries database (one listed, one listed late, one unlisted directory left alone, one with no workspace held back until its row names one), a 9 MiB tool output in chunks, live append, no re-upload after a restart, backfill, replaced file as a new generation, recovery of a file the server lost, a health report on the machine record equal to Tower's own status, verification against the server's content hash without a re-upload, a file rewritten in place past its first 4 KiB as a new generation with a content_mismatch issue, and owner deletion. Tower status: ${JSON.stringify(status)}`,
  );
} catch (error) {
  if (running) console.error("Server files", JSON.stringify(rows()));
  console.error("Tower status", await tower("transcripts", "status").catch((e) => String(e)));
  throw error;
} finally {
  try {
    await tower("--no-start", "daemon", "stop").catch(() => {});
  } finally {
    await stopFixturePool(bundle, env);
    await running?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}
