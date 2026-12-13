import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  DocError,
  requireObject,
  requireSequence,
  requireString,
} from "../shared/doc-validation.ts";
import type {
  DocActor,
  DocAnchorResolution,
  DocDocumentTarget,
  DocReanchorResult,
  DocThreadAnchor,
} from "../shared/docs.ts";
import { parseUnifiedDiff } from "../shared/patch-parser.ts";
import { hashBytes } from "./blobs.ts";
import type { PreparedAttachment } from "./doc-attachments.ts";
import type { DocCommit, DocStore } from "./doc-store.ts";
import {
  DocTargets,
  TARGET_LIMITS,
  type TargetColumns,
  targetColumns,
  targetFromColumns,
} from "./doc-targets.ts";

type ThreadRow = TargetColumns & { id: string; doc_id: string; doc_kind: string };
type AnchorRow = TargetColumns & {
  thread_id: string;
  frame: string | null;
  revision: number;
  author: "human" | "agent";
  agent_session_id: string | null;
  created_at: string;
  updated_at: string;
};

const anchorSelect = `SELECT a.*, CASE WHEN f.id IS NOT NULL THEN json_object(
  'id',f.id,'docId',f.doc_id,'hash',f.blob_hash,'mediaType',f.media_type,
  'width',f.width,'height',f.height,'byteLength',b.byte_length) END AS frame
  FROM thread_anchors a LEFT JOIN thread_anchor_frames f ON f.thread_id=a.thread_id
  LEFT JOIN blobs b ON b.hash=f.blob_hash`;

// Original evidence stays in threads. Only this module writes the current
// destination; callers compose commit() with their own message transaction.
export class DocAnchors {
  private readonly targets: DocTargets;
  constructor(
    private readonly db: Database,
    private readonly docs: DocStore,
    private readonly clock: () => string,
  ) {
    this.targets = new DocTargets(docs);
  }
  private thread(id: string): ThreadRow {
    const row = this.db.query<ThreadRow, [string]>("SELECT * FROM threads WHERE id=?").get(id);
    if (!row) throw new DocError("Thread not found", 404);
    return row;
  }
  get(id: string): DocThreadAnchor | null {
    const row = this.db.query<AnchorRow, [string]>(`${anchorSelect} WHERE a.thread_id=?`).get(id);
    return row ? this.fromRow(row) : null;
  }
  forDocument(id: string) {
    const rows = this.db.query<AnchorRow, [string]>(`${anchorSelect} WHERE a.doc_id=?`).all(id);
    return new Map(rows.map((row) => [row.thread_id, this.fromRow(row)]));
  }
  private fromRow(row: AnchorRow): DocThreadAnchor {
    const target = targetFromColumns(row) as DocDocumentTarget;
    if (target.kind === "media")
      target.locator.frame = row.frame ? JSON.parse(row.frame) : undefined;
    return {
      target,
      revision: row.revision,
      actor:
        row.author === "human"
          ? { role: "human", sessionId: null }
          : { role: "agent", sessionId: row.agent_session_id! },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  guard(id: string, value: unknown): { expectedSeq: number; expectedAnchorRevision: number } {
    const input = requireObject(value, "Re-anchor guard");
    const expectedSeq = requireSequence(input.expectedSeq);
    const expectedAnchorRevision = requireSequence(input.expectedAnchorRevision, true);
    const row = this.thread(id);
    this.docs.requireActive(row.doc_id);
    if (this.docs.get(row.doc_id).latestVersion?.seq !== expectedSeq)
      throw new DocError("Re-anchor conflict: latest publication changed", 409);
    if ((this.get(id)?.revision ?? 0) !== expectedAnchorRevision)
      throw new DocError(`Re-anchor conflict for ${id}: anchor revision changed`, 409);
    return { expectedSeq, expectedAnchorRevision };
  }
  async prepare(docId: string, value: unknown): Promise<DocDocumentTarget> {
    const target = requireObject(value, "Anchor destination");
    if (!["source", "rendered", "diff", "media"].includes(String(target.kind)))
      throw new DocError("A re-anchor needs a native document destination");
    const locator =
      target.locator === null ? null : requireObject(target.locator, "Anchor locator");
    for (const object of [target, locator]) {
      if (object && ["quote", "prefix", "suffix", "frame"].some((key) => key in object))
        throw new DocError(
          "Thread quotes are immutable; supply destination coordinates without quote, prefix, suffix or frame",
        );
    }
    if ((target.kind === "source" || target.kind === "diff") && locator) {
      const candidate = {
        ...target,
        locator: { ...locator, quote: "capture" },
      } as unknown as DocDocumentTarget;
      const range = await this.targets.sourceRange(docId, candidate, false);
      // An exact bounded excerpt is navigation evidence, not a replacement for
      // the original quotation. Full ranges remain readable from retained bytes.
      const quote = range.text.slice(0, TARGET_LIMITS.quote);
      return (await this.targets.target(docId, {
        ...target,
        locator: { ...locator, quote },
      })) as DocDocumentTarget;
    }
    return (await this.targets.target(docId, target)) as DocDocumentTarget;
  }
  async preparingFrame<T>(
    docId: string,
    target: DocDocumentTarget,
    snapshot: unknown,
    work: (frames: PreparedAttachment[]) => T,
  ): Promise<T> {
    if (target.kind !== "media") {
      if (snapshot !== undefined)
        throw new DocError("A media snapshot requires a media destination");
      return work([]);
    }
    const image = requireObject(snapshot, "Media snapshot");
    if (image.id !== undefined || image.capture !== undefined)
      throw new DocError("A media anchor requires its own full-frame PNG/JPEG snapshot");
    return this.docs.attachments.preparing(docId, [image], work);
  }
  // All guards are rechecked after preparation, inside the caller's transaction.
  commit(
    id: string,
    target: DocDocumentTarget,
    actor: DocActor,
    guard: unknown,
    frames: PreparedAttachment[],
  ) {
    if (!this.db.inTransaction) throw new Error("Anchor writes require a transaction");
    const expected = this.guard(id, guard);
    if (target.versionSeq !== expected.expectedSeq)
      throw new DocError("Re-anchor destination must name the latest publication");
    const row = this.thread(id);
    const current = this.get(id);
    const image = frames[0];
    if (target.kind === "media" && (!image || "existing" in image))
      throw new DocError("A media anchor requires a new snapshot");
    const old = current?.target ?? targetFromColumns(row);
    const withoutFrame = (value: typeof old) =>
      value.kind === "media"
        ? { ...value, locator: { time: value.locator.time, box: value.locator.box } }
        : value;
    if (
      canonicalJson(withoutFrame(old)) === canonicalJson(withoutFrame(target)) &&
      (target.kind !== "media" ||
        (image &&
          !("existing" in image) &&
          current?.target.kind === "media" &&
          current.target.locator.frame?.hash === image.hash))
    )
      return { threadId: id, revision: current?.revision ?? 0, changed: false };
    const revision = (current?.revision ?? 0) + 1;
    const time = this.clock();
    const columns = targetColumns(target);
    this.db.query("DELETE FROM thread_anchor_frames WHERE thread_id=?").run(id);
    this.db
      .query(`INSERT INTO thread_anchors(thread_id, doc_id, doc_kind, revision,
      target_kind, target_version_seq, target_path, locator_json, author, agent_session_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
      revision=excluded.revision, target_kind=excluded.target_kind, target_version_seq=excluded.target_version_seq,
      target_path=excluded.target_path, locator_json=excluded.locator_json, author=excluded.author,
      agent_session_id=excluded.agent_session_id, updated_at=excluded.updated_at`)
      .run(
        id,
        row.doc_id,
        row.doc_kind,
        revision,
        columns.target_kind,
        columns.target_version_seq,
        columns.target_path,
        columns.locator_json,
        actor.role,
        actor.sessionId,
        time,
        time,
      );
    if (image && !("existing" in image)) {
      this.db
        .query(
          "INSERT INTO blobs(hash, byte_length, created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING",
        )
        .run(image.hash, image.byteLength, time);
      this.db
        .query(`INSERT INTO thread_anchor_frames(id,thread_id,doc_id,anchor_revision,blob_hash,media_type,width,height)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(
          `image_${randomUUID().replaceAll("-", "")}`,
          id,
          row.doc_id,
          revision,
          image.hash,
          image.mediaType,
          image.width,
          image.height,
        );
    }
    return { threadId: id, revision, changed: true };
  }
  async reanchor(docId: string, value: unknown, commit: DocCommit): Promise<DocReanchorResult> {
    const input = requireObject(value, "Re-anchor batch");
    const actor = this.docs.validateActor(input.actor);
    const expectedSeq = requireSequence(input.expectedSeq);
    const key = requireString(input.operationKey, "Operation key", 200);
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 100)
      throw new DocError("Supply between 1 and 100 re-anchor entries");
    const items = input.items.map((value) => {
      const item = requireObject(value, "Re-anchor entry");
      return {
        ...item,
        threadId: requireString(item.threadId, "Thread ID", 200),
        expectedAnchorRevision: requireSequence(item.expectedAnchorRevision, true),
        target: item.target,
        mediaSnapshot: item.mediaSnapshot,
      };
    });
    if (new Set(items.map((item) => item.threadId)).size !== items.length)
      throw new DocError("Duplicate thread in re-anchor batch");
    const hash = hashBytes(canonicalJson(input));
    const replay = () => {
      const row = this.db
        .query<{ request_hash: string; result_json: string }, [string, string]>(
          "SELECT * FROM thread_anchor_operations WHERE doc_id=? AND operation_key=?",
        )
        .get(docId, key);
      if (row && row.request_hash !== hash)
        throw new DocError("Operation key was used for a different re-anchor", 409);
      return row
        ? ({ operationKey: key, results: JSON.parse(row.result_json) } as DocReanchorResult)
        : null;
    };
    const previous = replay();
    if (previous) return previous;
    this.docs.requireActive(docId);
    // Nested preparation keeps every prepared frame under a GC hold until the
    // single atomic commit. No membership becomes visible during preparation.
    const prepared: { target: DocDocumentTarget; frames: PreparedAttachment[] }[] = [];
    const prepare = async (index: number): Promise<DocReanchorResult> => {
      const item = items[index];
      if (item) {
        try {
          if (this.thread(item.threadId).doc_id !== docId)
            throw new DocError("Thread belongs to a different doc");
          const target = await this.prepare(docId, item.target);
          return await this.preparingFrame(docId, target, item.mediaSnapshot, (frames) => {
            prepared.push({ target, frames });
            return prepare(index + 1);
          });
        } catch (error) {
          if (error instanceof DocError)
            throw new DocError(`${item.threadId}: ${error.message}`, error.status);
          throw error;
        }
      }
      return commit(() =>
        this.db
          .transaction(() => {
            const previous = replay();
            if (previous) return previous;
            const results = items.map((item, index) => {
              if (this.thread(item.threadId).doc_id !== docId)
                throw new DocError("Thread membership changed", 409);
              return this.commit(
                item.threadId,
                prepared[index]!.target,
                actor,
                { expectedSeq, expectedAnchorRevision: item.expectedAnchorRevision },
                prepared[index]!.frames,
              );
            });
            if (results.some((result) => result.changed))
              this.db
                .query(
                  "UPDATE docs SET updated_at=?, discussion_revision=discussion_revision+1 WHERE id=?",
                )
                .run(this.clock(), docId);
            this.db
              .query(
                "INSERT INTO thread_anchor_operations(doc_id,operation_key,request_hash,result_json,created_at) VALUES (?,?,?,?,?)",
              )
              .run(docId, key, hash, JSON.stringify(results), this.clock());
            return { operationKey: key, results };
          })
          .immediate(),
      );
    };
    return prepare(0);
  }

  async resolve(id: string, versionSeq: number): Promise<DocAnchorResolution> {
    const row = this.thread(id);
    this.docs.version(row.doc_id, versionSeq);
    const anchor = this.get(id);
    const original = anchor?.target ?? targetFromColumns(row);
    const result: DocAnchorResolution = {
      threadId: id,
      anchorRevision: anchor?.revision ?? 0,
      versionSeq,
      state: "unplaced",
      target: null,
    };
    if (!["source", "rendered", "diff", "media"].includes(original.kind)) return result;
    const saved = original as DocDocumentTarget;
    if (saved.kind === "media" && !saved.locator.frame)
      saved.locator.frame = this.docs.attachments.list({ threadId: id }, "target")[0];
    let candidate: DocDocumentTarget = { ...saved, versionSeq };
    try {
      if (
        (saved.kind === "source" || saved.kind === "diff") &&
        saved.locator &&
        saved.versionSeq !== versionSeq
      ) {
        const range = await this.targets.sourceRange(row.doc_id, saved);
        const wanted = range.text.split("\n");
        let lines: { line: number; text: string }[];
        if (saved.kind === "source") {
          const bytes = await this.docs.readFile(row.doc_id, versionSeq, saved.path);
          let text: string;
          try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          } catch {
            return result;
          }
          if (text.includes("\0")) return result;
          const all = text.replaceAll("\r\n", "\n").split("\n");
          if (text.endsWith("\n")) all.pop();
          lines = all.map((text, index) => ({ line: index + 1, text }));
        } else {
          const file = parseUnifiedDiff(this.docs.patch(row.doc_id, versionSeq)).find(
            (file) => file.path === saved.path || file.oldPath === saved.path,
          );
          if (!file) return result;
          lines = file.lines.flatMap((line) => {
            const number = saved.locator!.side === "old" ? line.oldLine : line.newLine;
            return number === null ? [] : [{ line: number, text: line.text }];
          });
        }
        const matches: number[] = [];
        for (let index = 0; index <= lines.length - wanted.length; index++) {
          if (
            wanted.every(
              (text, offset) =>
                lines[index + offset]!.text === text &&
                lines[index + offset]!.line === lines[index]!.line + offset,
            )
          ) {
            matches.push(lines[index]!.line);
            if (matches.length > 1) return { ...result, state: "ambiguous" };
          }
        }
        if (!matches.length) return result;
        const locator = {
          start: matches[0]!,
          end: matches[0]! + wanted.length - 1,
          quote: saved.locator.quote,
        };
        candidate =
          saved.kind === "diff"
            ? { ...saved, versionSeq, locator: { ...locator, side: saved.locator.side } }
            : { ...saved, versionSeq, locator };
      } else if (saved.kind === "media") {
        if (
          this.docs.file(row.doc_id, saved.versionSeq, saved.path).hash !==
          this.docs.file(row.doc_id, versionSeq, saved.path).hash
        )
          return result;
      }
      const validated = (await this.targets.target(row.doc_id, candidate)) as DocDocumentTarget;
      // Saved snapshot ownership is unchanged during read-only navigation.
      if (validated.kind === "media" && saved.kind === "media")
        validated.locator.frame = saved.locator.frame;
      return {
        ...result,
        state: validated.kind === "rendered" ? "runtime-required" : "anchored",
        target: validated,
      };
    } catch (error) {
      if (error instanceof DocError && [400, 404].includes(error.status)) return result;
      throw error;
    }
  }
}
