import { randomUUID } from "node:crypto";
import type { ArtifactActor, ArtifactWatcher, ArtifactWatchResult } from "../shared/artifacts.ts";
import { AppError, can, type Principal } from "../shared/contracts.ts";
import type { Artifacts } from "./artifacts.ts";
import type { Workspace } from "./workspace.ts";

export interface ArtifactWatch {
  document: string;
  principal: Principal;
  info: ArtifactWatcher;
  result: Promise<ArtifactWatchResult>;
  finish: (result: ArtifactWatchResult) => void;
}
export class ArtifactWatches {
  private active = new Map<string, ArtifactWatch>();
  constructor(
    private w: Workspace,
    private artifacts: Artifacts,
  ) {}
  close() {
    for (const watch of this.active.values()) watch.finish({ result: "cancelled" });
  }
  all(id: string) {
    return [...this.active.values()].filter((watch) => watch.document === id);
  }
  current(id: string, session?: string) {
    return this.all(id).find((w) => !session || w.info.actor.sessionId === session);
  }
  terminal(id: string): ArtifactWatchResult | null {
    if (!this.w.one("SELECT 1 FROM artifacts WHERE id=?", id)) return { result: "deleted" };
    if (this.artifacts.store.get(id).state === "trashed")
      return {
        result: "trashed",
        versionSeq: this.artifacts.store.get(id).latestVersion?.seq ?? null,
        event: this.artifacts.lifecycle.events(id).findLast((e) => e.event === "trashed") ?? null,
      };
    return null;
  }
  open(
    id: string,
    principal: Principal,
    metadata: Record<string, unknown>,
    timeoutMs: number,
  ): ArtifactWatch {
    if (!can(principal, "artifacts:read") || !can(principal, "artifacts:notify"))
      throw new AppError("forbidden", "Watch requires artifact read and notification access", 403);
    this.w.access.require(this.w.access.artifact(id));
    this.artifacts.store.get(id);
    if (!metadata.session_id) metadata = { ...metadata, operator_kind: "user" };
    const operator = this.w.identify(principal, metadata);
    if (
      operator.session_id &&
      this.w.one("SELECT 1 FROM agent_sessions WHERE id=?", operator.session_id)
    )
      this.w.access.require(this.w.access.session(operator.session_id));
    const actor: ArtifactActor = operator.session_id
      ? { role: "agent", sessionId: operator.session_id }
      : { role: "human", sessionId: null };
    let resolve!: (value: ArtifactWatchResult) => void;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = JSON.stringify([id, actor.sessionId]);
    const watch: ArtifactWatch = {
      document: id,
      principal,
      info: {
        id: randomUUID(),
        kind: "watch",
        mode: "explicit",
        actor,
        connectedAt: this.w.now(),
        connectionState: "connected",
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
        this.w.onChange();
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
      this.w.recordArtifactWatch(
        { ...metadata, artifact_id: id, operation_key: watch.info.id },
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
    if (actor.sessionId) {
      const pending = this.artifacts.batches.next(id, actor.sessionId, principal.id);
      if (pending) watch.finish({ result: "comments", batchId: pending.batch_id });
    } else if (this.artifacts.conversations.hasPending(id)) watch.finish({ result: "comments" });
    return watch;
  }
  changed(name: string, input: Record<string, unknown>, actor: ArtifactActor) {
    const id = String(input.artifact_id);
    for (const watch of this.all(id)) {
      const terminal = this.terminal(id);
      if (terminal) {
        watch.finish(terminal);
        continue;
      }
      if (name === "docs_unlisten" && actor.sessionId === watch.info.actor.sessionId)
        watch.finish({ result: "cancelled" });
      if (name === "docs_submit" || name === "docs_retry_delivery") {
        const session = watch.info.actor.sessionId;
        const batch = session ? this.artifacts.batches.next(id, session, watch.principal.id) : null;
        if (batch) watch.finish({ result: "comments", batchId: batch.batch_id });
        else if (!session && this.artifacts.conversations.hasPending(id))
          watch.finish({ result: "comments" });
      }
    }
  }
}
