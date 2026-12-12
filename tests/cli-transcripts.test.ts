import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureApiToken, fixtureLogin } from "../scripts/fixture-auth.ts";
import { startServer } from "../server/index.ts";
import type { Machine } from "../shared/contracts.ts";
import type {
  TranscriptEntryDetail,
  TranscriptEntryPage,
  TranscriptSearchPage,
} from "../shared/transcript-entries.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

test("the CLI searches and reads transcripts synced to a running server", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-cli-transcripts-test-"));
  const running = await startServer({
    dataDir: join(root, "state"),
    port: 0,
    ownerUrl: "http://localhost:0",
  });
  const origin = running.settings.ownerUrl,
    w = running.workspace,
    env = {
      ...process.env,
      ALLGATHER_URL: origin,
      ALLGATHER_TOKEN: await fixtureApiToken(
        origin,
        await fixtureLogin(join(root, "state"), origin),
      ),
      ALLGATHER_CONFIG_DIR: join(root, "config"),
    };
  const invoke = async <T>(...args: string[]): Promise<T> => {
    const p = Bun.spawn([process.execPath, "--no-env-file", "cli/index.ts", ...args, "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return JSON.parse(out) as T;
  };
  try {
    const machine = w.execute(
        "machines_create",
        { name: "Workstation", operation_key: "machine-1" },
        fixtureOwner(w),
      ) as Machine,
      credential = w.executions.issueCredential(machine.id, "Test"),
      session = "11111111-2222-4333-8444-555555555555",
      record = (index: number, type: string, content: unknown) =>
        `${JSON.stringify({
          type,
          uuid: `r${index}`,
          timestamp: `2026-12-10T15:16:0${index}.000Z`,
          message: { role: type, content },
        })}\n`;
    w.run(
      "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
      credential.id,
      machine.id,
    );
    const uploaded = await fetch(
      `${origin}/api/tower/transcripts/claude-code/projects/-work/${session}.jsonl?offset=0`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${credential.access_key}` },
        body:
          record(1, "user", "Why does the pelican importer stall?") +
          record(2, "assistant", [
            { type: "text", text: "The pelican importer waits on a lock." },
            { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "lslocks" } },
          ]),
      },
    );
    expect(await uploaded.json()).toMatchObject({ generation: 0 });
    await w.transcriptIndex!.flush();

    const found = await invoke<TranscriptSearchPage>(
      "transcript",
      "search",
      "pelican",
      "importer",
      "--machine",
      machine.id,
      "--kind",
      "agent_message",
      "--kind",
      "tool_call",
      "--after",
      "2026-12-10T00:00:00Z",
      "--limit",
      "5",
    );
    expect(found.items).toMatchObject([
      {
        kind: "agent_message",
        harness: "claude-code",
        snippet: "The pelican importer waits on a lock.",
      },
    ]);
    const hit = found.items[0]!;
    expect(
      (
        await invoke<TranscriptSearchPage>(
          "transcript",
          "search",
          "lslocks",
          "--session",
          hit.session_id,
          "--tool",
          "Bash",
        )
      ).items,
    ).toHaveLength(1);
    const first = await invoke<TranscriptEntryPage>(
      "session",
      "transcript",
      "entries",
      hit.session_id,
      "--limit",
      "2",
      "--text-limit",
      "8",
    );
    expect(first.items.map((item) => [item.kind, item.text])).toEqual([
      ["user_message", "Why does"],
      ["agent_message", "The peli"],
    ]);
    const rest = await invoke<TranscriptEntryPage>(
      "session",
      "transcript",
      "entries",
      hit.session_id,
      "--cursor",
      first.next_cursor!,
      "--kind",
      "tool_call",
    );
    expect(rest.items.map((item) => item.tool_name)).toEqual(["Bash"]);
    const entry = await invoke<TranscriptEntryDetail>(
      "transcript",
      "entry",
      String(hit.entry_id),
      "--raw",
    );
    expect(entry.text).toBe("The pelican importer waits on a lock.");
    expect(JSON.parse(entry.raw!).uuid).toBe("r2");
    const guide = await invoke<{ guidance: string[] }>("guide");
    expect(guide.guidance.join("\n")).toContain("allgather transcript search QUERY");
  } finally {
    await running.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
