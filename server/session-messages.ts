import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError, can, type Principal } from "../shared/contracts.ts";
import { messageRequestDigest } from "../shared/session-message.ts";
import { uid, type Workspace } from "./workspace.ts";

type Input = Record<string, unknown>;
interface Message {
  id: string;
  sender: string;
  recipient: string;
  machine_id: string;
  tower_id: string;
  body: string;
  state: string;
  error: string | null;
  created_at: string;
}
export class SessionMessages {
  private readonly receipts = new EventTarget();
  push?: (message: Message) => "sending" | "unknown" | "failed";
  constructor(private w: Workspace) {}
  private verify(name: string, a: Input) {
    const proof = a.proof as {
      host_id: string;
      tower_id: string | null;
      timestamp: number;
      signature: string;
    };
    const credential = this.w.one<{ hash: string; machine_id: string }>(
      "SELECT c.hash,c.machine_id FROM tower_credentials c JOIN machines m ON m.active_credential_id=c.id AND m.id=c.machine_id WHERE m.host_id=? AND m.connected=1 AND c.revoked_at IS NULL",
      proof.host_id,
    );
    const payload = JSON.stringify([
      "allgather-session-message-v1",
      proof.host_id,
      proof.tower_id,
      proof.timestamp,
      messageRequestDigest(name, a),
    ]);
    if (
      !credential ||
      Math.abs(Date.parse(this.w.now()) - proof.timestamp) > 60000 ||
      !timingSafeEqual(
        createHmac("sha256", Buffer.from(credential.hash, "hex")).update(payload).digest(),
        Buffer.from(proof.signature, "hex"),
      )
    )
      throw new AppError(
        "invalid_session_proof",
        "A fresh proof from the paired Tower is required",
        403,
      );
    return { machine: credential.machine_id, tower: proof.tower_id };
  }
  private sessionId(machine: string, tower: string) {
    const bindings = this.w.all<{ session_id: string }>(
      "SELECT session_id FROM session_tower_links WHERE machine_id=?1 AND tower_id=?2 UNION SELECT session_id FROM session_runtimes WHERE machine_id=?1 AND tower_session_id=?2",
      machine,
      tower,
    );
    const ids = new Set(bindings.map((b) => this.w.sessions.resolve(b.session_id)));
    if (ids.size !== 1)
      throw new AppError(
        "session_unavailable",
        "Tower has no unique Allgather session binding",
        409,
      );
    return [...ids][0]!;
  }
  sender(a: Input) {
    const { machine, tower } = this.verify("sessions_send", a);
    if (tower === null)
      throw new AppError("invalid_session_proof", "Sending requires a Tower agent session", 403);
    this.w.access.require(this.w.access.machine(machine));
    return this.w.sessions.get(this.sessionId(machine, tower));
  }
  readInbox(a: Input, principal: Principal) {
    const { machine, tower } = this.verify("sessions_inbox", a);
    const target = a.target_session_id as string | undefined;
    if (tower !== null) {
      const id = this.sessionId(machine, tower);
      if (target !== undefined && this.w.sessions.resolve(target) !== id)
        throw new AppError("forbidden", "An agent can only read its own session inbox", 403);
      return this.inbox(id, a, { sql: "machine_id=? AND tower_id=?", args: [machine, tower] });
    }
    if (!can(principal, "sessions:inbox"))
      throw new AppError("forbidden", "Scope sessions:inbox is required", 403);
    if (!target)
      throw new AppError(
        "target_required",
        "Use allgather session inbox SESSION_ID outside an agent session",
      );
    const id = this.w.sessions.get(target).id;
    return this.inbox(id, a, this.w.access.machineSql("machine_id"));
  }
  enqueue(sender: string, a: Input) {
    const recipient = this.w.sessions.get(String(a.target_session_id)).id;
    const target = this.w.sessions.pushTarget(recipient);
    if (!target)
      throw new AppError(
        "session_unavailable",
        "No unique connected Tower can push to the recipient",
        409,
      );
    this.w.access.require(this.w.access.machine(target.machine_id));
    const id = uid("message");
    this.w.run(
      "INSERT INTO session_messages(id,sender,recipient,machine_id,tower_id,body,state,created_at) VALUES(?,?,?,?,?,?,'queued',?)",
      id,
      sender,
      recipient,
      target.machine_id,
      target.tower_id,
      String(a.body),
      this.w.now(),
    );
    return { id };
  }
  deliver(id: string) {
    const m = this.w.one<Message>("SELECT * FROM session_messages WHERE id=?", id)!;
    if (m.state === "queued") {
      this.w.access.require(
        this.w.access.session(m.recipient) && this.w.access.machine(m.machine_id),
      );
      const claimed = this.w.run(
        "UPDATE session_messages SET state='sending' WHERE id=? AND state='queued'",
        id,
      );
      if (!claimed.changes) return this.receipt(id);
      const state = this.push?.(m) ?? "failed";
      this.w.run(
        "UPDATE session_messages SET state=?,error=? WHERE id=? AND state='sending'",
        state,
        state === "failed" ? "Tower is disconnected or has disabled message push" : null,
        id,
      );
    }
    return this.receipt(id);
  }
  private receipt(id: string) {
    return this.w.one<
      Pick<Message, "id" | "sender" | "recipient" | "state" | "error" | "created_at">
    >("SELECT id,sender,recipient,state,error,created_at FROM session_messages WHERE id=?", id)!;
  }
  acknowledged(id: string) {
    this.receipts.dispatchEvent(new Event(id));
  }
  wait(id: string) {
    return new Promise<ReturnType<SessionMessages["receipt"]>>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.receipts.removeEventListener(id, finish);
        resolve(this.receipt(id));
      };
      const timer = setTimeout(finish, 5000);
      this.receipts.addEventListener(id, finish);
    });
  }
  private inbox(id: string, a: Input, route: { sql: string; args: string[] }) {
    const where = `FROM session_messages WHERE recipient IN (SELECT member_id FROM session_members WHERE session_id=?) AND (${route.sql}) AND state='sent'`;
    const cursor = Number(a.cursor),
      limit = Number(a.limit);
    const items = this.w.all(
      `SELECT id,sender,recipient,body,created_at ${where} ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`,
      id,
      ...route.args,
      limit,
      cursor,
    );
    const total = this.w.one<{ n: number }>(`SELECT COUNT(*) n ${where}`, id, ...route.args)!.n;
    return {
      items,
      total,
      next_cursor: cursor + items.length < total ? cursor + items.length : null,
    };
  }
}
