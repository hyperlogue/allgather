import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Machine, SessionCommand, SessionRuntime } from "../shared/contracts.ts";
import { fixtureLogin } from "./fixture-auth.ts";
import { startServer } from "./fixture-server.ts";
import { stopFixturePool, towerFixture } from "./tower-fixture.ts";

const bundle = towerFixture("ag-managed-");
const { root } = bundle;
const binary = bundle.cli,
  fixtureBin = join(root, "bin"),
  config = join(root, "config", "tower"),
  fixtureHome = join(root, "home");
mkdirSync(fixtureBin, { recursive: true, mode: 0o700 });
mkdirSync(fixtureHome, { recursive: true, mode: 0o700 });
mkdirSync(config, { recursive: true, mode: 0o700 });
mkdirSync(join(root, "runtime"), { recursive: true, mode: 0o700 });
writeFileSync(
  join(fixtureBin, "codex-acp"),
  `#!${process.execPath} --no-env-file\n${readFileSync(new URL("../tests/fixtures/acp-agent.mjs", import.meta.url), "utf8")}`,
  { mode: 0o700 },
);
writeFileSync(
  join(config, "config.toml"),
  '[scan]\nenabled=false\n[acp.agents]\ncodex=["codex-acp"]\n[allgather]\nscopes=["read","send","acp:control"]\n',
  { mode: 0o600 },
);
const trace = join(fixtureHome, "dispatches");
const env = {
  PATH: `${fixtureBin}:${dirname(process.execPath)}:/run/current-system/sw/bin:/usr/bin:/bin`,
  HOME: fixtureHome,
  XDG_STATE_HOME: join(root, "state"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_RUNTIME_DIR: join(root, "runtime"),
  TOKIO_WORKER_THREADS: "2",
};
const running = await startServer({
  dataDir: join(root, "server"),
  port: 0,
  ownerUrl: "http://localhost:0",
  gitSyncSeconds: 0,
});
const origin = running.settings.ownerUrl;
let login: ReturnType<typeof Bun.spawn> | undefined,
  cookie = "";
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function waitFor(check: () => boolean | Promise<boolean>, what: string) {
  const until = Date.now() + 45000;
  while (Date.now() < until) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out: ${what}`);
}
async function command(executable: string, args: string[], tolerate = false) {
  const p = Bun.spawn([executable, ...args], {
    env,
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => p.kill(), 15000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code && !tolerate)
      throw new Error(`Tower ${args[0]} failed: ${(err || out).slice(0, 500)}`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}
async function cli(args: string[], tolerate = false) {
  const out = await command(binary, ["--json", ...args], tolerate);
  return out ? JSON.parse(out) : null;
}
async function stopFixtureSessions() {
  const records = await cli(["ls", "--ownership", "owned"]);
  for (const record of records ?? []) await cli(["kill", record.id], true);
}
async function request(path: string, body?: unknown, bearer?: string) {
  const response = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie }),
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${path}: ${data.error?.code ?? response.status}`);
  return data;
}
const operation = <T>(name: string, body: unknown, bearer?: string): Promise<T> =>
  request(
    `/api/operations/${name}`,
    { operation_key: randomUUID(), ...(body as object) },
    bearer,
  ).then((data) => data.result as T);
async function* objects(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "",
    start = -1,
    depth = 0,
    quoted = false,
    escaped = false;
  for await (const chunk of stream) {
    for (const char of decoder.decode(chunk, { stream: true })) {
      buffer += char;
      if (start < 0) {
        if (/\s/.test(char)) {
          buffer = "";
          continue;
        }
        if (char !== "{") throw new Error("Tower login did not return JSON");
        start = 0;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        yield JSON.parse(buffer);
        buffer = "";
        start = -1;
      }
    }
  }
  if (buffer.trim()) throw new Error("Incomplete login result");
}
try {
  assert(
    running.settings.managedSessions,
    "Managed sessions are disabled; this runner verifies the normal enabled path",
  );
  cookie = await fixtureLogin(join(root, "server"), origin);
  const invitation = await request("/api/tower/invitations", {
    node_label: "Managed fixture",
  });
  login = Bun.spawn([binary, "--json", "login", origin, invitation.pairing_code], {
    env,
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => login?.kill(), 30000);
  let complete = false;
  try {
    for await (const message of objects(login.stdout as ReadableStream<Uint8Array>)) {
      assert(
        !("confirmation_token" in message) && !("access_key" in message),
        "Private enrollment credential was printed",
      );
      if (message.authorization_url) {
        assert(
          message.authorization_url.startsWith(origin + "/tower/enroll/"),
          "Wrong consent origin",
        );
        const info = await request(`/api/tower/enrollments/${message.id}`);
        assert(
          JSON.stringify(info.scopes) === JSON.stringify(["read"]),
          "Unexpected machine credential scopes",
        );
      }
      if (message.state === "complete") complete = true;
    }
    assert((await login.exited) === 0 && complete, "Browser enrollment did not complete");
  } finally {
    clearTimeout(deadline);
  }
  await cli([
    "rpc",
    "rules.put",
    JSON.stringify({
      rule: {
        id: "allow.fixture",
        from: "allgather",
        kind: "session",
        to: "harness:codex",
        action: "allow",
        created_by: "fixture",
        created_at: Date.now(),
      },
    }),
  ]);
  let machine!: Machine;
  await waitFor(() => {
    const row = running.workspace.one<{ id: string }>("SELECT id FROM machines LIMIT 1");
    if (!row) return false;
    machine = running.workspace.executions.machine(row.id);
    return machine.connected && machine.policy_status === "applied";
  }, "handshake and applied policy");
  assert(!!machine.harness_controls.codex, "Tower did not advertise Codex managed controls.");
  assert(machine.capabilities.includes("acp-proxy.v1"), "ACP transport was not negotiated");
  assert(
    !machine.capabilities.includes("managed-acp.v1"),
    "Legacy managed protocol is still advertised",
  );
  const launch = await operation<{ runtime: SessionRuntime; command: SessionCommand }>(
    "session_launch",
    { machine_id: machine.id, harness: "codex", cwd: root, label: "ACP fixture" },
  );
  const session = launch.runtime.session_id;
  const runtime = () => running.workspace.executions.runtime(session)!;
  const finished = (id: string) =>
    running.workspace.executions.command(id).result as { dispatch?: { state?: string } } | null;
  await waitFor(
    () => runtime().state === "idle" && !!runtime().acp_session_id,
    "native ACP initialization and session/new",
  );
  assert(runtime().protocol === "acp", "Managed session retained a native-specific protocol");
  assert(runtime().config_options?.[0]?.id === "model", "Native config options are not exposed");
  const prompt = async (text: string) =>
    operation<SessionCommand>("session_prompt", {
      target_session_id: session,
      content: [{ type: "text", text }],
    });
  const hello = await prompt("hello");
  await waitFor(
    () => finished(hello.id)?.dispatch?.state === "finished" && runtime().state === "idle",
    "native prompt completion",
  );
  assert(
    running.workspace
      .all<{ payload: string }>(
        "SELECT c.payload FROM session_events e JOIN session_event_content c USING(id) WHERE e.kind='agent_message_chunk'",
      )
      .some((row) => JSON.parse(row.payload).vendorField?.preserved),
    "ACP extension fields were discarded",
  );
  const form = await prompt("form");
  let question: { id: string; revision: number } | null = null;
  await waitFor(() => {
    question = running.workspace.one(
      "SELECT id,revision FROM session_requests WHERE state='pending'",
    );
    return !!question;
  }, "native elicitation reaching the client");
  let rejected = false;
  try {
    await operation("session_reply", {
      request_id: question!.id,
      expected_revision: question!.revision,
      response: { action: "accept", content: { email: "invalid" } },
    });
  } catch (error) {
    rejected = String(error).includes("invalid_response");
  }
  assert(rejected, "The ACP client did not validate the email format");
  await operation("session_reply", {
    request_id: question!.id,
    expected_revision: question!.revision,
    response: { action: "accept", content: { email: "fixture@example.invalid" } },
  });
  await waitFor(
    () => finished(form.id)?.dispatch?.state === "finished" && runtime().state === "idle",
    "native form reply and completion",
  );
  assert(
    !running.workspace.one(
      "SELECT 1 FROM session_event_content WHERE payload LIKE '%PRIVATE-ACP-FORM%'",
    ),
    "Private form payload reached the transcript",
  );
  const configured = await operation<SessionCommand>("session_configure", {
    target_session_id: session,
    config: { model: "large" },
  });
  await waitFor(
    () => finished(configured.id)?.dispatch?.state === "finished",
    "native configuration reply",
  );
  assert(
    runtime().config_options?.[0]?.currentValue === "large",
    "Native configuration result was lost",
  );
  const held = await prompt("wait");
  await waitFor(() => runtime().state === "running", "pending native prompt");
  await operation("session_cancel", { target_session_id: session });
  await waitFor(
    () => finished(held.id)?.dispatch?.state === "finished" && runtime().state === "idle",
    "native cancellation",
  );
  const history = runtime().acp_session_id;
  await cli(["daemon", "stop"]);
  await waitFor(
    () => !running.workspace.executions.machine(machine.id).connected,
    "Tower disconnect",
  );
  await cli(["daemon", "start"]);
  await waitFor(
    () =>
      running.workspace.executions.machine(machine.id).connected &&
      runtime().termination === "confirmed",
    "closed ACP connection after Tower restart",
  );
  const resumed = await operation<{ command: SessionCommand }>("session_resume", {
    machine_id: machine.id,
    target_session_id: session,
    cwd: root,
  });
  await waitFor(
    () =>
      finished(resumed.command.id)?.dispatch?.state === "finished" && runtime().state === "idle",
    "explicit native session/load",
  );
  assert(runtime().acp_session_id === history, "Native session identity changed during load");
  const dispatched = readFileSync(trace, "utf8").trim().split("\n");
  assert(
    dispatched.filter((line) => line.startsWith("prompt:")).length === 3,
    "Tower replayed or injected a prompt",
  );
  assert(dispatched.includes("session/load"), "The client did not send session/load");
  console.log(
    "Real Tower/Allgather ACP transport passed with a synthetic ACP agent: consent, policy, native initialization, extension callbacks, prompts, forms and client-side format checks, configuration, cancellation, explicit resume, no prompt replay, and private-payload redaction. No live provider was used.",
  );
} catch (error) {
  console.error(
    "ACP integration state",
    JSON.stringify({
      runtimes: running.workspace.all(
        "SELECT id,state,connected,fenced,active_prompt_id FROM session_runtimes",
      ),
      commands: running.workspace.all("SELECT id,kind,state,result FROM session_commands"),
    }),
  );
  throw error;
} finally {
  if (login?.exitCode === null) login.kill();
  try {
    await stopFixtureSessions();
  } catch {}
  try {
    await cli(["--no-start", "daemon", "stop"], true);
  } catch {}
  await stopFixturePool(bundle, env);
  await running.stop();
  rmSync(root, { recursive: true, force: true });
}
