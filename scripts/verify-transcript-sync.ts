import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Machine } from "../shared/contracts.ts";
import { fixtureOwner } from "../tests/fixtures/tower-controls.ts";
import { browserPasskeyLogin, browserSession } from "./browser.ts";
import { fixtureLoginLink } from "./fixture-auth.ts";
import { startServer } from "./fixture-server.ts";

const executable = process.env.ALLGATHER_TEST_BROWSER;
if (!executable) throw new Error("Set ALLGATHER_TEST_BROWSER to Chromium");
const directory = mkdtempSync(join(tmpdir(), "allgather-transcript-sync-ui-"));
const running = await startServer({
  dataDir: directory,
  port: 0,
  ownerUrl: "http://localhost:0",
  gitSyncSeconds: 0,
});
const origin = running.settings.ownerUrl,
  w = running.workspace,
  claude = "11111111-2222-4333-8444-555555555555",
  codex = "99999999-2222-4333-8444-555555555555",
  antigravity = "77777777-2222-4333-8444-555555555555",
  lines = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  at = (second: number) => new Date(Date.UTC(2026, 11, 10, 15, 0, second)).toISOString();
let browser: Awaited<ReturnType<typeof browserSession>> | undefined;
try {
  const machine = w.execute(
      "machines_create",
      { name: "Workstation", operation_key: "machine-1" },
      fixtureOwner(w),
    ) as Machine,
    credential = w.executions.issueCredential(machine.id, "Synthetic peer");
  w.run(
    "UPDATE machines SET connected=1,active_credential_id=? WHERE id=?",
    credential.id,
    machine.id,
  );
  const put = async (path: string, body: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}/api/tower/transcripts/${path}?offset=0`, {
      method: "PUT",
      headers: { authorization: `Bearer ${credential.access_key}`, ...headers },
      body,
    });
    if (!response.ok) throw new Error(`Upload failed: ${response.status} ${await response.text()}`);
  };
  const turns = Array.from({ length: 130 }, (_, turn) => [
    {
      type: "user",
      uuid: `u${turn}`,
      timestamp: at(turn * 3),
      cwd: "/work/harbor",
      message: { role: "user", content: `Question ${turn}: where does the heron config live?` },
    },
    {
      type: "assistant",
      uuid: `a${turn}`,
      timestamp: at(turn * 3 + 1),
      message: {
        id: `msg_${turn}`,
        model: "claude-opus-5-5",
        usage: { input_tokens: 10, output_tokens: 20 },
        content: [
          { type: "thinking", thinking: `Considering turn ${turn}` },
          { type: "text", text: `Answer ${turn}: the heron config is under settings.` },
          {
            type: "tool_use",
            id: `toolu_${turn}`,
            name: "Bash",
            input: { command: `rg heron-${turn}` },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: `r${turn}`,
      timestamp: at(turn * 3 + 2),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `toolu_${turn}`,
            is_error: turn === 129,
            content:
              turn === 129 ? `kestrel failure ${"x".repeat(40000)}` : `settings/heron-${turn}.toml`,
          },
        ],
      },
    },
  ]).flat();
  await put(
    `claude-code/projects/-work-harbor/${claude}.jsonl`,
    lines([{ type: "ai-title", aiTitle: "Heron config hunt", sessionId: claude }, ...turns]),
  );
  await put(
    `claude-code/projects/-work-harbor/${claude}/subagents/agent-a1.jsonl`,
    lines([
      {
        type: "assistant",
        uuid: "sub1",
        isSidechain: true,
        agentId: "a1",
        timestamp: at(390),
        message: {
          id: "msg_s",
          content: [{ type: "text", text: "Subagent found the osprey fixture." }],
        },
      },
    ]),
  );
  await put(
    `codex/sessions/2026/12/11/rollout-2026-12-11T08-48-12-${codex}.jsonl`,
    lines([
      { timestamp: at(500), type: "session_meta", payload: { id: codex, cwd: "/work/harbor" } },
      {
        timestamp: at(501),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Rename the osprey module" }],
          internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
        },
      },
      {
        timestamp: at(502),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Renamed osprey to falcon." }],
        },
      },
    ]),
  );
  await put(
    `antigravity/brain/${antigravity}/.system_generated/logs/transcript_full.jsonl`,
    lines([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: at(600),
        content: "Audit the gannet ingress",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: at(601),
        content: "The gannet ingress is healthy.",
      },
    ]),
    { "x-session-cwd": encodeURIComponent("/work/harbor") },
  );
  await w.transcriptIndex!.flush();
  const sessions = w.all<{ harness: string; session_id: string }>(
      "SELECT DISTINCT harness,session_id FROM transcript_files ORDER BY harness",
    ),
    target = sessions.find((row) => row.harness === "claude-code")!.session_id;
  if (sessions.length !== 3) throw new Error("Each harness should create its own session");

  browser = await browserSession(executable);
  const b = browser,
    shot = async (name: string) => {
      const directory = process.env.ALLGATHER_VERIFY_SHOTS;
      if (!directory) return;
      const { data } = (await b.command("Page.captureScreenshot", { format: "png" })) as {
        data: string;
      };
      writeFileSync(join(directory, `${name}.png`), Buffer.from(data, "base64"));
    };
  await b.command("Emulation.setDeviceMetricsOverride", {
    width: 1360,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await b.command("Page.navigate", { url: origin });
  await browserPasskeyLogin(b, await fixtureLoginLink(directory));
  await b.until("!!document.querySelector('.app-header')");
  await b.command("Page.navigate", { url: `${origin}/?view=sessions&project=&session=${target}` });
  await b.until(
    `document.querySelector('.session-heading h2')?.textContent==='Heron config hunt' && document.querySelector('.session-state')?.textContent.includes('Transcript synced')`,
  );
  await b.until(
    `document.querySelectorAll('.transcript [data-entry]').length===200 && document.querySelector('.session-coverage')?.textContent.includes('Synced from Workstation · claude-code · 2 files')`,
  );
  if (
    !(await b.evaluate(`(()=>{
      const rows=[...document.querySelectorAll('.transcript [data-entry]')], text=document.querySelector('.transcript').textContent;
      const last=rows.find(row=>row.textContent.includes('kestrel failure'));
      return text.includes('Answer 129: the heron config is under settings.') && !text.includes('Answer 10:') &&
        text.includes('Subagent found the osprey fixture.') && !!document.querySelector('.transcript .status-chip') &&
        last.querySelector('strong').textContent==='Tool result · Bash' && last.textContent.includes('Error') && last.textContent.includes('Show all (40 KB)') &&
        [...document.querySelectorAll('.transcript > button')].some(button=>button.textContent==='Load earlier') && !document.querySelector('.session-composer');
    })()`))
  )
    throw new Error(
      "The synced transcript window, subagent entry, error result or paging control is incorrect",
    );
  await shot("synced-transcript");
  await b.evaluate(
    `[...document.querySelectorAll('.transcript > button')].find(button=>button.textContent==='Load earlier').click()`,
  );
  await b.until(`document.querySelectorAll('.transcript [data-entry]').length===400`);
  await b.evaluate(
    `(()=>{const last=[...document.querySelectorAll('.transcript [data-entry]')].find(row=>row.textContent.includes('kestrel failure')); last.querySelector('details').open=true; [...last.querySelectorAll('button')].find(button=>button.textContent.startsWith('Show all')).click();})()`,
  );
  await b.until(
    `[...document.querySelectorAll('.transcript [data-entry]')].find(row=>row.textContent.includes('kestrel failure')).querySelector('.message-content').textContent.length>40000`,
  );

  await put(
    `claude-code/projects/-work-harbor/${claude}/subagents/agent-a2.jsonl`,
    lines([
      {
        type: "assistant",
        uuid: "sub2",
        isSidechain: true,
        timestamp: at(900),
        message: {
          id: "msg_t",
          content: [{ type: "text", text: "A late petrel observation arrived." }],
        },
      },
    ]),
  );
  await b.until(
    `document.querySelector('.transcript').textContent.includes('A late petrel observation arrived.')`,
  );

  await b.evaluate(`(()=>{
    const input=document.querySelector('.session-list input[type=search]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'osprey');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await b.until(`document.querySelectorAll('.transcript-hits .split-row').length===3`);
  await shot("transcript-search");
  await b.evaluate(
    `[...document.querySelectorAll('.transcript-hits .split-row')].find(row=>row.textContent.includes('Renamed osprey to falcon')).click()`,
  );
  await b.until(
    `document.querySelector('.transcript [data-current]')?.textContent.includes('Renamed osprey to falcon.') && document.querySelector('.session-state')?.textContent.includes('Transcript synced')`,
  );
  await b.evaluate(`(()=>{
    const input=document.querySelector('.session-list input[type=search]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'heron-3');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await b.until(`document.querySelectorAll('.transcript-hits .split-row').length>=2`);
  await b.evaluate(
    `[...document.querySelectorAll('.transcript-hits .split-row')].find(row=>row.textContent.includes('settings/heron-3.toml')).click()`,
  );
  await b.until(
    `document.querySelector('.transcript [data-current]')?.textContent.includes('settings/heron-3.toml') && [...document.querySelectorAll('.transcript > button')].some(button=>button.textContent==='Load later')`,
  );
  await shot("anchored-entry");
  const reported = await fetch(`${origin}/api/tower/health`, {
    method: "PUT",
    headers: { authorization: `Bearer ${credential.access_key}` },
    body: JSON.stringify({
      reported_at: Date.now(),
      transcripts: {
        state: "syncing",
        tracked_files: 5,
        pending_files: 2,
        pending_bytes: 3 * 1048576,
        skipped_files: 0,
        deleted_files: 0,
        last_upload_at: Date.now(),
        last_verified_at: Date.now(),
        issues: [
          {
            kind: "content_mismatch",
            harness: "claude-code",
            path: `projects/-work-harbor/${claude}.jsonl`,
            detected_at: Date.now(),
            detail: "Local bytes differ from the uploaded copy; uploading it again",
          },
        ],
      },
    }),
  });
  if (!reported.ok) throw new Error(`Health report failed: ${reported.status}`);
  await b.evaluate(
    `[...document.querySelectorAll('.heading-actions button')].find(button=>button.textContent==='Machines').click()`,
  );
  await b.until(
    `/Transcripts: 5 files · 0\\.\\d MiB synced · 2 files \\(3\\.0 MiB\\) pending/.test(document.querySelector('.machine-list')?.textContent ?? '') && document.querySelector('.machine-issues summary')?.textContent.includes('1 transcript sync issue')`,
  );
  await b.evaluate(`document.querySelector('.machine-issues').open=true`);
  await b.until(
    `document.querySelector('.machine-issues li')?.textContent.includes('content mismatch') && document.querySelector('.machine-issues li').textContent.includes('Local bytes differ')`,
  );
  await shot("machine-health");
  if (await b.evaluate(`document.querySelector('.machine-list').textContent.includes('reported ')`))
    throw new Error("A fresh health report was marked stale");
  w.run(
    "UPDATE machine_health SET received_at=?",
    new Date(Date.now() - 3 * 3600 * 1000).toISOString(),
  );
  w.onChange("machines");
  await b.until(
    `/pending · reported 3 hours? ago|pending · reported 3h/.test(document.querySelector('.machine-list')?.textContent ?? '')`,
  );
  await shot("machine-health-stale");
  await b.command("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await b.until(`document.documentElement.scrollWidth<=innerWidth`);
  await shot("mobile");
  console.log(
    "Transcript sync browser (synthetic peer): three harness sessions, synced status and source line, newest window, earlier paging, full entry text, live append, transcript search, anchored hit, machine sync health with an issue and a stale report, mobile layout passed",
  );
} finally {
  await browser?.close();
  await running.stop();
  rmSync(directory, { recursive: true, force: true });
}
