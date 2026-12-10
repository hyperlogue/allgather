import { randomUUID } from "node:crypto";
import { AppError, can, type Principal } from "../shared/contracts.ts";
import type { DocActor, DocWatcher, DocWatchResult } from "../shared/docs.ts";
import type { Docs } from "./docs.ts";
import { hasWatcherIdentity, watcherLabel, watcherRecipient } from "./watcher-recipients.ts";
import type { Workspace } from "./workspace.ts";

export interface DocWatch {
  document: string;
  recipient: string;
  principal: Principal;
  info: DocWatcher;
  result: Promise<DocWatchResult>;
  finish: (result: DocWatchResult) => void;
}
export class DocWatches {
  private active = new Map<string, DocWatch>();
  constructor(
    private w: Workspace,
    private docs: Docs,
  ) {}
  close() {
    for (const watch of this.active.values()) watch.finish({ result: "cancelled" });
  }
  all(id: string) {
    return [...this.active.values()].filter((watch) => watch.document === id);
  }
  current(id: string, session?: string) {
    return this.all(id).find((w) => !session || w.recipient === session);
  }
  terminal(id: string): DocWatchResult | null {
    if (!this.w.one("SELECT 1 FROM docs WHERE id=?", id)) return { result: "deleted" };
    if (this.docs.store.get(id).state === "trashed")
      return {
        result: "trashed",
        versionSeq: this.docs.store.get(id).latestVersion?.seq ?? null,
        event: this.docs.lifecycle.events(id).findLast((e) => e.event === "trashed") ?? null,
      };
    return null;
  }
  open(
    id: string,
    principal: Principal,
    metadata: Record<string, unknown>,
    timeoutMs: number,
  ): DocWatch {
    if (!can(principal, "docs:read") || !can(principal, "docs:notify"))
      throw new AppError("forbidden", "Watch requires doc read and notification access", 403);
    this.w.access.require(this.w.access.doc(id));
    this.docs.store.get(id);
    const { watcher_pid, watcher_name, ...operatorInput } = metadata;
    const identity = { watcher_pid, watcher_name };
    metadata = operatorInput.session_id
      ? operatorInput
      : { ...operatorInput, operator_kind: "user" };
    const operator = this.w.identify(principal, metadata);
    if (operator.session_id && hasWatcherIdentity(identity))
      throw new AppError("invalid_input", "Session watches cannot also name a watcher", 400);
    const recipient = operator.session_id ?? watcherRecipient(principal, identity);
    if (!recipient)
      throw new AppError(
        "invalid_input",
        "A watch without a session needs a watcher_pid or watcher_name",
        400,
      );
    if (
      operator.session_id &&
      this.w.one("SELECT 1 FROM agent_sessions WHERE id=?", operator.session_id)
    )
      this.w.access.require(this.w.access.session(operator.session_id));
    const actor: DocActor = operator.session_id
      ? { role: "agent", sessionId: operator.session_id }
      : { role: "human", sessionId: null };
    let resolve!: (value: DocWatchResult) => void;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = JSON.stringify([id, recipient]);
    const watch: DocWatch = {
      document: id,
      recipient,
      principal,
      info: {
        id: randomUUID(),
        kind: "watch",
        mode: "explicit",
        actor,
        connectedAt: this.w.now(),
        connectionState: "connected",
        ...(operator.session_id ? {} : { label: watcherLabel(principal, identity) }),
      },
      result: new Promise((done) => {
        resolve = done;
      }),
      finish: (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.active.get(key) === watch) this.active.delete(key);
        resolve(result);
        this.w.onChange("docs", `doc:${id}`);
      },
    };
    const terminal = this.terminal(id);
    if (terminal) {
      watch.finish(terminal);
      return watch;
    }
    const old = this.active.get(key);
    this.active.set(key, watch);
    try {
      this.w.recordDocWatch(
        { ...metadata, doc_id: id, operation_key: watch.info.id },
        principal,
        () => {
          return watch.info;
        },
      );
    } catch (error) {
      if (old) this.active.set(key, old);
      else this.active.delete(key);
      throw error;
    }
    old?.finish({ result: "superseded" });
    if (timeoutMs)
      timer = setTimeout(() => watch.finish(this.terminal(id) ?? { result: "timeout" }), timeoutMs);
    const pending = this.docs.batches.next(id, recipient, principal.id);
    if (pending) watch.finish({ result: "comments", batchId: pending.batch_id });
    return watch;
  }
  changed(name: string, input: Record<string, unknown>, actor: DocActor) {
    const id = String(input.doc_id);
    for (const watch of this.all(id)) {
      const terminal = this.terminal(id);
      if (terminal) {
        watch.finish(terminal);
        continue;
      }
      if (name === "docs_unlisten" && actor.sessionId === watch.info.actor.sessionId)
        watch.finish({ result: "cancelled" });
      if (name === "docs_submit" || name === "docs_retry_delivery") {
        const batch = this.docs.batches.next(id, watch.recipient, watch.principal.id);
        if (batch) watch.finish({ result: "comments", batchId: batch.batch_id });
      }
    }
  }
}
