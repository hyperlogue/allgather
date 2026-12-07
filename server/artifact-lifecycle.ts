import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  ArtifactError,
  optionalText,
  requireObject,
  requireString,
} from "../shared/artifact-validation.ts";
import type { ArtifactLifecycleEvent } from "../shared/artifacts.ts";
import { nowIso } from "./artifact-clock.ts";
import { artifactComment, createArtifactComment } from "./artifact-comments.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import type { WorkerRecords } from "./worker-records.ts";

type EventRow = {
  id: string;
  seq: number;
  artifact_id: string;
  event: "trashed" | "restored";
  operation_key: string;
  actor: "human" | "agent";
  agent_session_id: string | null;
  message: string | null;
  comment_id: string | null;
  created_at: string;
};

export class ArtifactAlreadyTrashedError extends ArtifactError {
  constructor() {
    super("Artifact is already trashed", 409);
  }
}

export function trashCommentBody(value: unknown): string | null {
  const comment = value === undefined ? null : requireObject(value, "Trash Comment");
  if (comment && Object.keys(comment).some((key) => key !== "body"))
    throw new ArtifactError("Trash Comments accept only body");
  return optionalText(comment?.body, "Trash Comment body")?.trim() || null;
}

function eventFromRow(db: Database, row: EventRow): ArtifactLifecycleEvent {
  return {
    id: row.id,
    seq: row.seq,
    artifactId: row.artifact_id,
    event: row.event,
    operationKey: row.operation_key,
    actor:
      row.actor === "human"
        ? { role: "human", sessionId: null }
        : { role: "agent", sessionId: row.agent_session_id! },
    comment: row.comment_id ? artifactComment(db, row.comment_id) : null,
    createdAt: row.created_at,
  };
}

// Preparation validates retry identity without writes, so collaboration can require
// delivery before committing. The synchronous commit rechecks state and retry input.
export class ArtifactLifecycle {
  constructor(
    private readonly db: Database,
    private readonly artifacts: ArtifactStore,
    private readonly clock: () => string = nowIso,
    private readonly workerRecords?: WorkerRecords,
    private readonly retentionDays = 30,
  ) {}

  events(id: string): ArtifactLifecycleEvent[] {
    this.artifacts.get(id);
    return this.db
      .query<EventRow, [string]>("SELECT * FROM artifact_events WHERE artifact_id = ? ORDER BY seq")
      .all(id)
      .map((row) => eventFromRow(this.db, row));
  }

  transition(id: string, value: unknown): { event: ArtifactLifecycleEvent; replayed: boolean } {
    return this.prepare(id, value).commit();
  }

  prepare(id: string, value: unknown) {
    const input = requireObject(value, "Lifecycle transition");
    const actor = this.artifacts.validateActor(input.actor);
    const operationKey = requireString(input.operationKey, "operationKey", 200);
    if (input.event !== "trashed" && input.event !== "restored")
      throw new ArtifactError("Lifecycle event must be trashed or restored");
    const event = input.event;
    if (input.message !== undefined)
      throw new ArtifactError("Use comment.body for a Trash operation Comment");
    const message = trashCommentBody(input.comment);
    if (event === "restored" && message !== null)
      throw new ArtifactError("Only moving to Trash accepts a Comment");
    const check = () => {
      const artifact = this.artifacts.get(id);
      const previous = this.db
        .query<EventRow, [string, string]>(
          "SELECT * FROM artifact_events WHERE artifact_id = ? AND operation_key = ?",
        )
        .get(id, operationKey);
      if (previous) {
        if (
          previous.event !== event ||
          previous.message !== message ||
          previous.actor !== actor.role ||
          previous.agent_session_id !== actor.sessionId
        ) {
          throw new ArtifactError(
            "Lifecycle operation key was already used for a different transition",
            409,
          );
        }
        return previous;
      }
      const state = event === "trashed" ? "trashed" : "active";
      if (artifact.state === state) {
        if (state === "trashed") throw new ArtifactAlreadyTrashedError();
        throw new ArtifactError(`Artifact is already ${state}`, 409);
      }
      return null;
    };
    const previous = check();
    const eventId =
      previous?.id ??
      `event_${createHash("sha256")
        .update(JSON.stringify([id, actor, operationKey]))
        .digest("hex")
        .slice(0, 32)}`;
    return {
      replayed: !!previous,
      notification:
        !previous && event === "trashed"
          ? {
              lifecycleEventId: eventId,
              comment: message ? { id: `comment_${eventId}`, body: message } : null,
            }
          : null,
      commit: () =>
        this.db
          .transaction(() => {
            const previous = check();
            if (previous) return { event: eventFromRow(this.db, previous), replayed: true };
            const state = event === "trashed" ? "trashed" : "active";
            const time = this.clock();
            this.db
              .query(
                "UPDATE artifacts SET state = ?, trashed_at = ?, purge_after = ?, updated_at = ?, discussion_revision = discussion_revision + 1 WHERE id = ?",
              )
              .run(
                state,
                state === "trashed" ? time : null,
                state === "trashed"
                  ? new Date(Date.parse(time) + this.retentionDays * 86400000).toISOString()
                  : null,
                time,
                id,
              );
            const savedComment = message
              ? createArtifactComment(this.db, `comment_${eventId}`, id, actor, message, time)
              : null;
            this.db
              .query(`INSERT INTO artifact_events(id, artifact_id, event, operation_key, actor, agent_session_id, message, created_at, comment_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(
                eventId,
                id,
                event,
                operationKey,
                actor.role,
                actor.sessionId,
                message,
                time,
                savedComment?.id ?? null,
              );
            if (state === "trashed") {
              this.workerRecords?.retire(id);
              this.db
                .query(
                  "DELETE FROM thread_claims WHERE thread_id IN (SELECT id FROM threads WHERE artifact_id = ?)",
                )
                .run(id);
            }
            const stored = this.db
              .query<EventRow, [string]>("SELECT * FROM artifact_events WHERE id = ?")
              .get(eventId)!;
            return { event: eventFromRow(this.db, stored), replayed: false };
          })
          .immediate(),
    };
  }
}
