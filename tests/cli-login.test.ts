import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fixtureApproveCliLogin,
  fixtureCliLoginProcess,
  fixtureLogin,
  fixtureResources,
} from "../scripts/fixture-auth.ts";
import { fixtureBrowserCookie } from "../scripts/fixture-passkey.ts";
import { createApp, Updates } from "../server/app.ts";
import { Auth, revokeCredentials } from "../server/auth.ts";
import { startServer } from "../server/index.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";

const cliGrant = {
  name: "Remote CLI",
  scopes: ["tasks:read"],
  resource_grants: { project_ids: [], machine_ids: [], unassigned: true },
  permission_modes: {},
};
const random = () => randomBytes(32).toString("base64url");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function setup() {
  const db = openDatabase(":memory:");
  const auth = new Auth(db, "https://owner.example", "https://mcp.example");
  const w = new Workspace(db);
  const app = createApp(w, auth, new Updates());
  const cookie = fixtureBrowserCookie(db);
  const owner = { cookie, origin: auth.baseUrl };
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.fetch(
      new Request(auth.baseUrl + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const start = async (cli: boolean, tower: Record<string, unknown> | null) => {
    const verifier = random();
    const response = await request("/api/cli/logins", {
      verifier_hash: sha(verifier),
      device: { hostname: "devbox", platform: "linux" },
      cli,
      tower,
    });
    expect(response.status).toBe(201);
    return { verifier, ...(await response.json()) };
  };
  const approve = (id: string, body: unknown, headers: Record<string, string> = owner) =>
    request(`/api/cli/logins/${id}/approve`, body, headers);
  return { db, w, auth, cookie, owner, request, start, approve, app };
}

test("CLI login binds the approval code to the starting terminal and derives both pairing codes", async () => {
  const s = setup();
  try {
    const login = await s.start(true, { state: "none", host_id: "host-a" });
    expect(login.approval_url).toBe(`https://owner.example/cli/login/${login.login_id}`);
    expect(login.approval_url).not.toContain(login.verifier);
    const info = await (
      await s.request(`/api/cli/logins/${login.login_id}`, undefined, s.owner)
    ).json();
    expect(info).toMatchObject({
      cli: true,
      state: "pending",
      device: { hostname: "devbox" },
      tower: { state: "none", machine: null },
    });
    expect((await s.request(`/api/cli/logins/${login.login_id}`)).status).toBe(403);
    expect((await s.approve(login.login_id, { cli: cliGrant }, {})).status).toBe(403);
    const exchange = (body: Record<string, unknown>) =>
      s.request("/api/cli/logins/exchange", { login_id: login.login_id, ...body });
    expect(
      (await exchange({ approval_code: `agl_${random()}`, verifier: login.verifier })).status,
    ).toBe(401);
    const approved = await (
      await s.approve(login.login_id, { cli: cliGrant, tower: { scopes: ["read"] } })
    ).json();
    expect(approved.approval_code).toMatch(/^agl_/);
    expect((await s.approve(login.login_id, { cli: cliGrant })).status).toBe(409);
    expect(
      (await exchange({ approval_code: approved.approval_code, verifier: random() })).status,
    ).toBe(401);
    expect(
      (await exchange({ approval_code: `agl_${random()}`, verifier: login.verifier })).status,
    ).toBe(401);
    const body = { approval_code: approved.approval_code, verifier: login.verifier };
    const codes = await (await exchange(body)).json();
    expect(await (await exchange(body)).json()).toEqual(codes);
    expect(JSON.stringify(s.db.query("SELECT * FROM cli_logins").all())).not.toContain(
      approved.approval_code,
    );
    const claimed = await s.request("/api/cli/pairings/claim", {
      pairing_code: codes.cli_pairing_code,
      request_id: random(),
    });
    expect(claimed.status).toBe(200);
    const enrolled = await s.request("/api/tower/enrollments", {
      pairing_code: codes.tower_pairing_code,
      request_id: random(),
      host_id: "host-a",
      tower_version: "fixture",
      requested_scopes: ["read", "send"],
    });
    expect(enrolled.status).toBe(201);
    expect((await enrolled.json()).scopes).toEqual(["read"]);
  } finally {
    s.db.close();
  }
});

test("CLI login supports Tower-only approval, re-pairs known hosts, and closes on deny, expiry and recovery", async () => {
  const s = setup();
  try {
    const machine = s.w.execute(
      "machines_create",
      { name: "Known node", operation_key: "known" },
      { id: "owner", kind: "owner", scopes: ["admin"] },
    ) as { id: string };
    s.db.query("UPDATE machines SET host_id='host-known' WHERE id=?").run(machine.id);
    const towerOnly = await s.start(false, {
      state: "other",
      origin: "https://old.example",
      host_id: "host-known",
    });
    const info = await (
      await s.request(`/api/cli/logins/${towerOnly.login_id}`, undefined, s.owner)
    ).json();
    expect(info.tower.machine).toEqual({ id: machine.id, name: "Known node" });
    expect((await s.approve(towerOnly.login_id, { cli: cliGrant })).status).toBe(400);
    const approved = await (
      await s.approve(towerOnly.login_id, { tower: { scopes: ["read"], machine_id: machine.id } })
    ).json();
    const codes = await (
      await s.request("/api/cli/logins/exchange", {
        login_id: towerOnly.login_id,
        approval_code: approved.approval_code,
        verifier: towerOnly.verifier,
      })
    ).json();
    expect(codes.cli_pairing_code).toBeNull();
    const enrolled = await s.request("/api/tower/enrollments", {
      pairing_code: codes.tower_pairing_code,
      request_id: random(),
      host_id: "host-known",
      tower_version: "fixture",
      requested_scopes: ["read"],
    });
    expect((await enrolled.json()).machine_id).toBe(machine.id);

    const denied = await s.start(true, null);
    expect((await s.request(`/api/cli/logins/${denied.login_id}/deny`, {}, s.owner)).status).toBe(
      200,
    );
    expect((await s.approve(denied.login_id, { cli: cliGrant })).status).toBe(409);

    const expired = await s.start(true, null);
    const late = await (await s.approve(expired.login_id, { cli: cliGrant })).json();
    s.db.query("UPDATE cli_logins SET expires_at='2000-01-01' WHERE id=?").run(expired.login_id);
    expect(
      (
        await s.request("/api/cli/logins/exchange", {
          login_id: expired.login_id,
          approval_code: late.approval_code,
          verifier: expired.verifier,
        })
      ).status,
    ).toBe(401);

    const reset = await s.start(true, null);
    const pending = await (await s.approve(reset.login_id, { cli: cliGrant })).json();
    revokeCredentials(s.db);
    expect(
      (
        await s.request("/api/cli/logins/exchange", {
          login_id: reset.login_id,
          approval_code: pending.approval_code,
          verifier: reset.verifier,
        })
      ).status,
    ).toBe(401);
  } finally {
    s.db.close();
  }
});

function fakeTower(dir: string, status: Record<string, unknown> | null) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const statusFile = join(dir, "tower-status.json"),
    codeFile = join(dir, "tower-code");
  if (status) writeFileSync(statusFile, JSON.stringify(status));
  writeFileSync(
    join(bin, "tower-cli"),
    `#!/bin/sh
if [ "$1" = --json ] && [ "$2" = daemon ] && [ "$3" = status ]; then
  [ -f "${statusFile}" ] || { echo "unknown command" >&2; exit 2; }
  cat "${statusFile}"; exit 0
fi
if [ "$1" = login ] && [ "$3" = --pairing-code-stdin ]; then
  printf '%s\\n' "$2" > "${codeFile}.url"
  cat > "${codeFile}"; echo '{"state":"complete"}'; exit 0
fi
echo "unexpected: $*" >&2; exit 3
`,
  );
  chmodSync(join(bin, "tower-cli"), 0o755);
  return { bin, codeFile };
}

test("allgather login pairs Tower through tower-cli and honors Tower flags", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allgather-cli-login-"));
  const running = await startServer({
    dataDir: join(dir, "state"),
    port: 0,
    ownerUrl: "http://localhost:0",
    gitSyncSeconds: 0,
  });
  try {
    const url = running.settings.ownerUrl;
    const cookie = await fixtureLogin(running.settings.dataDir, url);
    const tower = fakeTower(dir, { mode: "standalone", host_id: "host-cli", allgather: {} });
    const env = {
      ...process.env,
      PATH: `${tower.bin}:${process.env.PATH}`,
      HOME: dir,
      XDG_CONFIG_HOME: dir,
      XDG_STATE_HOME: dir,
      ALLGATHER_URL: undefined,
      ALLGATHER_CONFIG_DIR: join(dir, "config"),
      ALLGATHER_TOKEN: undefined,
    };
    const cli = (args: string[], approval: (id: string) => Record<string, unknown>) =>
      fixtureCliLoginProcess(
        [process.execPath, "--no-env-file", "cli/index.ts", "login", url, ...args, "--code-stdin"],
        env,
        async (id) => {
          const info = await (
            await fetch(`${url}/api/cli/logins/${id}`, { headers: { cookie, origin: url } })
          ).json();
          seen.push(info);
          return (await fixtureApproveCliLogin(url, cookie, id, approval(id))).approval_code;
        },
      );
    const seen: { cli: boolean; tower: { state: string; host_id?: string } | null }[] = [];
    const both = await cli(["--tower", "--json"], () => ({
      cli: { ...cliGrant, resource_grants: fixtureResources },
      tower: { scopes: ["read", "send"] },
    }));
    expect(both.exit).toBe(0);
    expect(JSON.parse(both.out)).toEqual({
      authenticated: true,
      server: url,
      cli: "signed_in",
      tower: "paired",
    });
    expect(seen[0]).toMatchObject({ cli: true, tower: { state: "none", host_id: "host-cli" } });
    expect(readFileSync(`${tower.codeFile}.url`, "utf8").trim()).toBe(url);
    const enrolled = await fetch(`${url}/api/tower/enrollments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pairing_code: readFileSync(tower.codeFile, "utf8").trim(),
        request_id: random(),
        host_id: "host-cli",
        tower_version: "fixture",
        requested_scopes: ["read", "send"],
      }),
    });
    expect(enrolled.status).toBe(201);

    writeFileSync(
      join(dir, "tower-status.json"),
      JSON.stringify({ mode: "allgather", host_id: "host-cli", allgather: { origin: url } }),
    );
    const same = await cli(["--tower-only"], () => ({}));
    expect(same.exit).toBe(1);
    expect(same.err).toContain("already connected");

    writeFileSync(
      join(dir, "tower-status.json"),
      JSON.stringify({
        mode: "allgather",
        host_id: "host-cli",
        allgather: { origin: "https://old.example" },
      }),
    );
    const approvals = seen.length;
    const skipped = await cli([], () => ({ cli: cliGrant }));
    expect(skipped.exit).toBe(0);
    expect(skipped.err).toContain(`already signed in to ${url}`);
    expect(skipped.err).toContain("connected to https://old.example");
    expect(JSON.parse(skipped.out)).toEqual({
      authenticated: true,
      server: url,
      cli: "already_signed_in",
      tower: "not_requested",
    });
    expect(seen.length).toBe(approvals);

    const other = await cli(["--force"], () => ({ cli: cliGrant }));
    expect(other.exit).toBe(0);
    expect(other.err).not.toContain("already signed in");
    expect(JSON.parse(other.out)).toMatchObject({ cli: "signed_in", tower: "not_requested" });
    expect(seen.at(-1)).toMatchObject({ cli: true, tower: null });
    expect((await cli(["--force", "--tower-only"], () => ({}))).err).toContain(
      "--force cannot be combined with --tower-only",
    );

    const towerOnly = await cli(["--tower-only"], () => ({ tower: { scopes: ["read"] } }));
    expect(towerOnly.exit).toBe(0);
    expect(JSON.parse(towerOnly.out)).toMatchObject({
      authenticated: false,
      cli: "not_requested",
      tower: "paired",
    });
    expect(seen.at(-1)).toMatchObject({ cli: false, tower: { state: "other" } });

    const towerOnSignedIn = await cli(["--tower"], () => ({ tower: { scopes: ["read"] } }));
    expect(towerOnSignedIn.exit).toBe(0);
    expect(JSON.parse(towerOnSignedIn.out)).toEqual({
      authenticated: true,
      server: url,
      cli: "already_signed_in",
      tower: "paired",
    });
    expect(seen.at(-1)).toMatchObject({ cli: false, tower: { state: "other" } });

    const credentials = join(dir, "config", "credentials.json");
    const saved = JSON.parse(readFileSync(credentials, "utf8"));
    saved[url].access_token = random();
    writeFileSync(credentials, JSON.stringify(saved));
    const declined = await cli(["--tower"], () => ({ cli: cliGrant }));
    expect(declined.exit).toBe(0);
    expect(declined.err).not.toContain("already signed in");
    expect(JSON.parse(declined.out)).toMatchObject({ cli: "signed_in", tower: "not_approved" });
  } finally {
    await running.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allgather login wizard prompts for the server and offers Tower with a default yes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allgather-cli-wizard-"));
  const running = await startServer({
    dataDir: join(dir, "state"),
    port: 0,
    ownerUrl: "http://localhost:0",
    gitSyncSeconds: 0,
  });
  try {
    const url = running.settings.ownerUrl;
    const cookie = await fixtureLogin(running.settings.dataDir, url);
    const tower = fakeTower(dir, { mode: "standalone", allgather: {} });
    let output = "",
      stage = 0;
    let closed!: () => void;
    const exited = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const child = Bun.spawn([process.execPath, "--no-env-file", "cli/index.ts", "login"], {
      env: {
        ...process.env,
        PATH: `${tower.bin}:${process.env.PATH}`,
        HOME: dir,
        XDG_CONFIG_HOME: dir,
        XDG_STATE_HOME: dir,
        ALLGATHER_URL: undefined,
        ALLGATHER_CONFIG_DIR: join(dir, "config"),
        ALLGATHER_TOKEN: undefined,
      },
      terminal: {
        data(terminal, data) {
          output += new TextDecoder().decode(data);
          if (stage === 0 && output.includes("Allgather server URL")) {
            stage = 1;
            terminal.write(`${url}\r`);
          }
          if (stage === 1 && output.includes("Also connect Tower on this machine? [Y/n]")) {
            stage = 2;
            terminal.write("\r");
          }
          const match = /\/cli\/login\/(cli-login-[A-Za-z0-9_-]{43})/.exec(output);
          if (stage === 2 && match && output.includes("Approval code (hidden): ")) {
            stage = 3;
            void fixtureApproveCliLogin(url, cookie, match[1], {
              cli: cliGrant,
              tower: { scopes: ["read"] },
            }).then((approved) => terminal.write(`${approved.approval_code}\r`));
          }
        },
        exit: () => closed(),
      },
    });
    const timer = setTimeout(() => child.kill(), 20000);
    try {
      expect(await child.exited).toBe(0);
      await exited;
      expect(output).toContain('"tower": "paired"');
      expect(readFileSync(tower.codeFile, "utf8").trim()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      clearTimeout(timer);
      child.terminal?.close();
    }
  } finally {
    await running.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
