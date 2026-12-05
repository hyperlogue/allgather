import { createHash } from "node:crypto";
import { z } from "zod";
import { cliLoginStart, loginApprovalCode, towerStatus } from "../shared/cli-login.ts";
import { AppError, type Principal } from "../shared/contracts.ts";
import { towerInvitationInput } from "../shared/tower-enrollment.ts";
import { hash, isBrowserOwner, secret } from "./auth.ts";
import type { CliPairings } from "./cli-pairing.ts";
import type { TowerEnrollment } from "./tower-enrollment.ts";
import type { Workspace } from "./workspace.ts";

interface LoginRow {
  id: string;
  verifier_hash: string;
  device: string;
  cli: number;
  tower: string | null;
  state: "pending" | "approved" | "denied" | "exchanged";
  code_hash: string | null;
  cli_pairing_id: string | null;
  tower_invitation_id: string | null;
  created_at: string;
  expires_at: string;
}
const approveInput = z
  .object({
    cli: z.record(z.string(), z.unknown()).optional(),
    tower: towerInvitationInput.optional(),
  })
  .strict();
const exchangeInput = z
  .object({
    login_id: z.string().regex(/^cli-login-[A-Za-z0-9_-]{43}$/),
    approval_code: loginApprovalCode,
    verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
const derive = (kind: "cli" | "tower", id: string, code: string) =>
  createHash("sha256")
    .update(`Allgather CLI login ${kind} code v1\0${id}\0${code}`)
    .digest("base64url");

export class CliLogins {
  constructor(
    private w: Workspace,
    private origin: string,
    private cliPairings: CliPairings,
    private tower: TowerEnrollment,
  ) {}
  private now() {
    return this.w.now();
  }
  private owner(p: Principal) {
    if (!isBrowserOwner(this.w.db, p, this.now()))
      throw new AppError("forbidden", "Approve CLI logins in the owner browser", 403);
  }
  private row(id: string) {
    const row = this.w.one<LoginRow>("SELECT * FROM cli_logins WHERE id=?", id);
    if (!row) throw new AppError("not_found", "CLI login request not found", 404);
    return row;
  }
  start(input: unknown) {
    const parsed = cliLoginStart.safeParse(input);
    if (!parsed.success) throw new AppError("invalid_input", "Invalid CLI login request", 400);
    const a = parsed.data;
    if (!a.cli && !a.tower)
      throw new AppError("invalid_input", "Request a CLI credential, Tower pairing, or both");
    const at = this.now();
    const count = this.w.one<{ n: number }>(
      "SELECT count(*) n FROM cli_logins WHERE state='pending' AND expires_at>?",
      at,
    )?.n;
    if ((count ?? 0) >= 100)
      throw new AppError("login_capacity", "Too many pending CLI logins; try again later", 429);
    const id = `cli-login-${secret()}`,
      expires = new Date(Date.parse(at) + 600000).toISOString();
    this.w.run(
      "INSERT INTO cli_logins(id,verifier_hash,device,cli,tower,state,created_at,expires_at) VALUES(?,?,?,?,?,'pending',?,?)",
      id,
      a.verifier_hash,
      JSON.stringify(a.device),
      a.cli ? 1 : 0,
      a.tower ? JSON.stringify(a.tower) : null,
      at,
      expires,
    );
    return {
      login_id: id,
      approval_url: `${this.origin}/cli/login/${id}`,
      expires_at: expires,
    };
  }
  info(id: string, owner: Principal) {
    this.owner(owner);
    const row = this.row(id);
    const tower = row.tower ? towerStatus.parse(JSON.parse(row.tower)) : null;
    const machine = tower?.host_id
      ? (this.w.one<{ id: string; name: string }>(
          "SELECT id,name FROM machines WHERE host_id=?",
          tower.host_id,
        ) ?? null)
      : null;
    return {
      login_id: row.id,
      device: JSON.parse(row.device),
      cli: !!row.cli,
      tower: tower && { ...tower, machine },
      state: row.state === "pending" && row.expires_at <= this.now() ? "expired" : row.state,
      expires_at: row.expires_at,
      server_url: this.origin,
    };
  }
  approve(id: string, input: unknown, owner: Principal) {
    this.owner(owner);
    const parsed = approveInput.safeParse(input);
    if (!parsed.success) throw new AppError("invalid_input", "Invalid login approval", 400);
    const a = parsed.data;
    return this.w.db
      .transaction(() => {
        const row = this.row(id);
        if (row.state !== "pending" || row.expires_at <= this.now())
          throw new AppError("login_closed", "This CLI login request is no longer pending", 409);
        if (!!row.cli !== !!a.cli)
          throw new AppError(
            "invalid_input",
            row.cli ? "Choose the CLI access to grant" : "This login did not request a CLI",
          );
        if (a.tower && !row.tower)
          throw new AppError("invalid_input", "This login did not request Tower pairing");
        if (!a.cli && !a.tower)
          throw new AppError("invalid_input", "Approve the CLI, Tower, or both");
        const code = `agl_${secret()}`,
          expires = new Date(Date.parse(this.now()) + 600000).toISOString();
        const cli = a.cli ? this.cliPairings.open(a.cli, owner, derive("cli", id, code)) : null;
        const tower = a.tower ? this.tower.invite(a.tower, owner, derive("tower", id, code)) : null;
        this.w.run(
          "UPDATE cli_logins SET state='approved',code_hash=?,cli_pairing_id=?,tower_invitation_id=?,expires_at=? WHERE id=?",
          hash(code),
          cli?.pairing_id ?? null,
          tower?.invitation_id ?? null,
          expires,
          id,
        );
        return {
          approval_code: code,
          cli_pairing_id: cli?.pairing_id ?? null,
          tower_invitation_id: tower?.invitation_id ?? null,
          expires_at: expires,
        };
      })
      .immediate();
  }
  deny(id: string, owner: Principal) {
    this.owner(owner);
    const row = this.row(id);
    if (row.state !== "pending")
      throw new AppError("login_closed", "This CLI login request is no longer pending", 409);
    this.w.run("UPDATE cli_logins SET state='denied' WHERE id=?", id);
    return { state: "denied" };
  }
  exchange(input: unknown) {
    const parsed = exchangeInput.safeParse(input);
    if (!parsed.success) throw new AppError("invalid_input", "Enter the approval code", 400);
    const { login_id: id, approval_code: code, verifier } = parsed.data;
    return this.w.db
      .transaction(() => {
        const row = this.w.one<LoginRow>("SELECT * FROM cli_logins WHERE id=?", id);
        if (
          !row ||
          !["approved", "exchanged"].includes(row.state) ||
          row.expires_at <= this.now() ||
          row.verifier_hash !== hash(verifier) ||
          row.code_hash !== hash(code)
        )
          throw new AppError(
            "invalid_approval_code",
            "The approval code does not match this login; start allgather login again",
            401,
          );
        this.w.run("UPDATE cli_logins SET state='exchanged' WHERE id=?", id);
        return {
          cli_pairing_code: row.cli_pairing_id ? derive("cli", id, code) : null,
          tower_pairing_code: row.tower_invitation_id ? derive("tower", id, code) : null,
        };
      })
      .immediate();
  }
}
