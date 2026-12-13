import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureApiToken, fixtureLogin } from "../scripts/fixture-auth.ts";
import { startServer } from "../scripts/fixture-server.ts";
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
    const entry = ["backup", "restore"].includes(args[0] ?? "") ? "server/cli.ts" : "cli/index.ts";
    const p = Bun.spawn([process.execPath, "--no-env-file", entry, ...args, "--json"], {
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

    const archive = join(root, "backup.zip"),
      restored = join(root, "restored");
    await invoke("backup", archive, "--data-dir", join(root, "state"));
    await invoke("restore", archive, "--data-dir", restored);
    expect(existsSync(join(root, "state", "transcripts", machine.id))).toBe(true);
    expect(existsSync(join(restored, "transcripts"))).toBe(false);
    expect(existsSync(join(restored, "transcripts.sqlite"))).toBe(false);
    const second = await startServer({
      dataDir: restored,
      port: 0,
      ownerUrl: "http://localhost:0",
    });
    try {
      const again = second.workspace,
        url = `${second.settings.ownerUrl}/api/tower/transcripts/claude-code`,
        paired = again.executions.issueCredential(machine.id, "Paired again"),
        headers = { authorization: `Bearer ${paired.access_key}` };
      expect(
        (
          await fetch(`${url}?session=${session}`, {
            headers: { authorization: `Bearer ${credential.access_key}` },
          })
        ).status,
      ).toBe(401);
      again.run(
        "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
        paired.id,
        machine.id,
      );
      const status = (await (await fetch(`${url}?session=${session}`, { headers })).json()) as {
        sessions: { files: { length: number }[] }[];
      };
      expect(status).toMatchObject({ sessions: [{ files: [{ length: 0 }] }] });
      const search = () =>
        (
          again.execute(
            "transcripts_search",
            { query: "pelican" },
            fixtureOwner(again),
          ) as TranscriptSearchPage
        ).items.length;
      await again.transcriptIndex!.flush();
      expect(search()).toBe(0);
      const resent = await fetch(`${url}/projects/-work/${session}.jsonl?offset=0`, {
        method: "PUT",
        headers,
        body: record(1, "user", "Why does the pelican importer stall?"),
      });
      expect(resent.status).toBe(200);
      await again.transcriptIndex!.flush();
      expect(search()).toBe(1);
    } finally {
      await second.stop();
    }
  } finally {
    await running.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
