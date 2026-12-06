import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import type { TowerStatus } from "../shared/cli-login.ts";
import { readApprovalCode } from "./approval-code.ts";
import { baseUrl, Client, postLogin } from "./client.ts";
import type { OperatorMetadata } from "./operator.ts";

type Flags = Record<string, string | boolean | string[]>;
interface TowerProbe {
  binary: string;
  status: TowerStatus | null;
  problem?: string;
}
type TowerOutcome =
  | "paired"
  | "already_connected"
  | "declined"
  | "not_installed"
  | "not_requested"
  | "not_approved"
  | "failed";

const say = (line = "") => process.stderr.write(`${line}\n`);
const step = (n: number, total: number, title: string) => say(`\n[${n}/${total}] ${title}`);

async function ask(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}
async function confirm(question: string, fallback: boolean) {
  for (;;) {
    const answer = (await ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
    if (!answer) return fallback;
    if (["y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
  }
}
async function run(command: string[], stdin?: string) {
  const child = Bun.spawn(command, {
    stdin: stdin === undefined ? "ignore" : new Blob([`${stdin}\n`]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 60000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}
export async function probeTower(origin: string): Promise<TowerProbe | null> {
  const binary = Bun.which("tower-cli");
  if (!binary) return null;
  const result = await run([binary, "--json", "daemon", "status"]).catch((error: Error) => ({
    stdout: "",
    stderr: error.message,
    code: 1,
  }));
  if (result.code !== 0)
    return {
      binary,
      status: null,
      problem: result.stderr.trim() || "tower-cli daemon status failed",
    };
  try {
    const raw = JSON.parse(result.stdout) as {
      mode?: string;
      host_id?: string;
      allgather?: { origin?: string };
    };
    const host_id = typeof raw.host_id === "string" ? raw.host_id : undefined;
    if (raw.mode !== "allgather") return { binary, status: { state: "none", host_id } };
    if (typeof raw.allgather?.origin !== "string")
      return { binary, status: null, problem: "this Tower does not report its Allgather server" };
    const towerOrigin = new URL(raw.allgather.origin).origin;
    return {
      binary,
      status: { state: towerOrigin === origin ? "same" : "other", origin: towerOrigin, host_id },
    };
  } catch {
    return { binary, status: null, problem: "tower-cli returned an unreadable status" };
  }
}
async function chooseTower(probe: TowerProbe | null, origin: string, flags: Flags, tty: boolean) {
  const forced = flags.tower === true || flags["tower-only"] === true;
  if (flags["no-tower"] === true) return { pair: false, outcome: "declined" as const };
  if (!probe) {
    if (forced) throw new Error("tower-cli is not installed or not on PATH.");
    say("Tower: tower-cli not found; skipping Tower.");
    return { pair: false, outcome: "not_installed" as const };
  }
  if (!probe.status) {
    say(`Tower: cannot read its Allgather connection (${probe.problem}).`);
    if (!forced) {
      say("Update Tower to detect its connection, or pass --tower to pair it anyway.");
      return { pair: false, outcome: "not_requested" as const };
    }
    return {
      pair: true,
      outcome: "not_approved" as const,
      status: { state: "none" } as TowerStatus,
    };
  }
  const status = probe.status;
  if (status.state === "same") {
    say(`Tower: already connected to ${origin}. Nothing to do.`);
    if (flags["tower-only"] === true) throw new Error("Tower is already connected to this server.");
    return { pair: false, outcome: "already_connected" as const, status };
  }
  if (status.state === "other") {
    say(`Warning: Tower on this machine is connected to ${status.origin}.`);
    say(`Pairing it with ${origin} moves Tower off ${status.origin}.`);
    if (forced) return { pair: true, outcome: "not_approved" as const, status };
    if (!tty) return { pair: false, outcome: "not_requested" as const, status };
    return (await confirm(`Move Tower to ${origin}?`, false))
      ? { pair: true, outcome: "not_approved" as const, status }
      : { pair: false, outcome: "declined" as const, status };
  }
  say("Tower: installed and not connected to Allgather.");
  if (forced) return { pair: true, outcome: "not_approved" as const, status };
  if (!tty) return { pair: false, outcome: "not_requested" as const, status };
  return (await confirm("Also connect Tower on this machine?", true))
    ? { pair: true, outcome: "not_approved" as const, status }
    : { pair: false, outcome: "declined" as const, status };
}
export async function login(positional: string[], flags: Flags, operator: OperatorMetadata) {
  if (flags["pairing-code-stdin"] !== undefined)
    throw new Error("--pairing-code-stdin was replaced by --code-stdin.");
  if (flags.scope !== undefined)
    throw new Error("Choose CLI permissions in the browser when approving the login.");
  if (flags.tower === true && flags["no-tower"] === true)
    throw new Error("Use either --tower or --no-tower.");
  if (flags["tower-only"] === true && flags["no-tower"] === true)
    throw new Error("--tower-only cannot be combined with --no-tower.");
  if (flags.force === true && flags["tower-only"] === true)
    throw new Error("--force cannot be combined with --tower-only.");
  const tty = !!process.stdin.isTTY && !!process.stderr.isTTY && flags["code-stdin"] !== true;
  const total = 3;
  step(1, total, "Server");
  let supplied: string | undefined =
    positional[1] ?? (typeof flags.url === "string" ? flags.url : undefined);
  if (!supplied && tty) {
    let fallback: string | undefined;
    try {
      fallback = baseUrl();
    } catch {
      fallback = undefined;
    }
    supplied = (await ask(`Allgather server URL${fallback ? ` [${fallback}]` : ""}: `)) || fallback;
  }
  const client = new Client(supplied, undefined, operator);
  const origin = client.url;
  say(`Server: ${origin}`);
  const signedIn =
    flags["tower-only"] !== true && flags.force !== true && (await client.signedIn());
  const wantCli = flags["tower-only"] !== true && !signedIn;
  if (signedIn) say(`CLI: already signed in to ${origin}. Pass --force to sign in again.`);
  step(2, total, "Tower");
  const probe = await probeTower(origin);
  const tower = await chooseTower(probe, origin, flags, tty);
  if (!wantCli && !tower.pair) {
    if (!signedIn) throw new Error("Nothing to log in: Tower is not being paired.");
    return {
      authenticated: true,
      server: origin,
      cli: "already_signed_in" as const,
      tower: tower.outcome as TowerOutcome,
    };
  }
  step(3, total, "Approve in the browser");
  const verifier = randomBytes(32).toString("base64url");
  const device = { hostname: hostname().slice(0, 160) || "unknown", platform: process.platform };
  const started = (await postLogin(origin, "/api/cli/logins", {
    verifier_hash: createHash("sha256").update(verifier).digest("hex"),
    device,
    cli: wantCli,
    tower: tower.pair ? tower.status : null,
  })) as { login_id: string; approval_url: string; expires_at: string };
  say("Open this link signed in as the owner, review the request, and approve it:");
  say(`  ${started.approval_url}`);
  say("Then paste the approval code shown in the browser.");
  const code = await readApprovalCode(!tty);
  const codes = (await postLogin(origin, "/api/cli/logins/exchange", {
    login_id: started.login_id,
    approval_code: code,
    verifier,
  })) as { cli_pairing_code: string | null; tower_pairing_code: string | null };
  let authenticated = signedIn;
  if (wantCli) {
    if (!codes.cli_pairing_code) throw new Error("The server did not approve the CLI login.");
    await client.loginPairing(codes.cli_pairing_code);
    authenticated = true;
    say(`CLI: signed in to ${origin}.`);
  }
  let towerOutcome: TowerOutcome = tower.outcome;
  let towerError: string | undefined;
  if (tower.pair && codes.tower_pairing_code && probe) {
    const result = await run(
      [probe.binary, "login", origin, "--pairing-code-stdin", "--name", device.hostname],
      codes.tower_pairing_code,
    );
    if (result.code === 0) {
      towerOutcome = "paired";
      say(`Tower: paired with ${origin}.`);
    } else {
      towerOutcome = "failed";
      towerError = result.stderr.trim() || `tower-cli exited with status ${result.code}`;
      say(`Tower: pairing failed: ${towerError}`);
    }
  } else if (tower.pair) say("Tower: the owner did not approve Tower pairing.");
  return {
    authenticated,
    server: origin,
    cli: signedIn
      ? ("already_signed_in" as const)
      : wantCli
        ? ("signed_in" as const)
        : ("not_requested" as const),
    tower: towerOutcome,
    ...(towerError ? { tower_error: towerError } : {}),
  };
}
