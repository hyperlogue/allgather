import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { DocError, requireObject } from "../shared/doc-validation.ts";
import type {
  DocActor,
  DocClaim,
  DocComment,
  DocCommentAcknowledgment,
  DocCommentResult,
  DocKind,
  DocPlacement,
  DocTarget,
  DocThread,
  DocVersionTarget,
  Representation,
} from "../shared/docs.ts";
import { docReferenceContext, hasUnsentDocThread } from "../shared/docs.ts";
import { DocAnchors } from "./doc-anchors.ts";
import type { DocAttachments, PreparedAttachment } from "./doc-attachments.ts";
import { nowIso } from "./doc-clock.ts";
import { docComment, docComments } from "./doc-comments.ts";
import type { DocCommit, DocStore } from "./doc-store.ts";
import { DocTargets, type TargetColumns, targetColumns, targetFromColumns } from "./doc-targets.ts";

function messageBody(value: unknown, images: number): string {
  if (typeof value !== "string" || value.length > 1024 * 1024 || (!value.trim() && !images))
    throw new DocError("A message needs text or an image (text is limited to 1048576 characters)");
  return value;
}
type AuthoredRow = {
  author: "human" | "agent";
  agent_session_id: string | null;
};
type ThreadRow = TargetColumns &
  AuthoredRow & {
    id: string;
    doc_id: string;
    doc_kind: DocKind;
    body: string;
    status: "open" | "resolved";
    legacy_anchor_json: string | null;
    created_at: string;
    updated_at: string;
    sent_at: string | null;
    ever_delivered: number;
    status_unsent: number;
    block_id: string | null;
    block_revision: number | null;
    snapshot: number | null;
  };
const threadSelect = `SELECT t.*, b.block_id, b.revision AS block_revision, b.snapshot
  FROM threads t LEFT JOIN page_thread_blocks b ON b.thread_id=t.id`;
type CommentRow = Omit<TargetColumns, "target_kind"> &
  AuthoredRow & {
    id: string;
    thread_id: string;
    doc_id: string;
    body: string;
    context_version_seq: number | null;
    context_representation: Representation | null;
    target_kind: DocVersionTarget["kind"] | null;
    legacy_reference_json: string | null;
    created_at: string;
    sent_at: string | null;
  };
function authorFromRow(row: AuthoredRow): DocActor {
  return row.author === "human"
    ? { role: "human", sessionId: null }
    : { role: "agent", sessionId: row.agent_session_id! };
}
function commentFromRow(row: CommentRow): DocComment {
  return {
    id: row.id,
    threadId: row.thread_id,
    docId: row.doc_id,
    author: authorFromRow(row),
    body: row.body,
    context:
      row.context_version_seq === null
        ? { versionSeq: null, representation: null }
        : {
            versionSeq: row.context_version_seq,
            representation: row.context_representation,
          },
    target:
      row.target_kind === null
        ? null
        : (targetFromColumns({ ...row, target_kind: row.target_kind }) as DocVersionTarget),
    legacy: row.legacy_reference_json === null ? null : JSON.parse(row.legacy_reference_json),
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}
// Conversation writes and delivery stamps share one store transaction. SSE and
// wakeup transports are owned by the collaboration boundary, after commit.
export class DocConversations {
  private readonly targets: DocTargets;
  readonly anchors: DocAnchors;
  constructor(
    private readonly db: Database,
    private readonly docs: DocStore,
    private readonly clock: () => string = nowIso,
  ) {
    this.targets = new DocTargets(docs);
    this.anchors = new DocAnchors(db, docs, clock);
  }
  private touch(id: string, time = this.clock()): void {
    this.db
      .query(
        "UPDATE docs SET updated_at = ?, discussion_revision = discussion_revision + 1 WHERE id = ?",
      )
      .run(time, id);
  }
  private row(id: string): ThreadRow {
    const row = this.db.query<ThreadRow, [string]>(`${threadSelect} WHERE t.id = ?`).get(id);
    if (!row) throw new DocError("Thread not found", 404);
    this.docs.header(row.doc_id);
    return row;
  }
  private editable(author: DocActor, original: AuthoredRow): void {
    if (
      author.role === "agent" &&
      (original.author !== "agent" || original.agent_session_id !== author.sessionId)
    ) {
      throw new DocError("Agents may edit only their own messages");
    }
  }
  private withFrame<T extends DocTarget | null>(
    target: T,
    images: DocAttachments["list"],
    owner:
      | {
          threadId: string;
        }
      | {
          commentId: string;
        },
  ): T {
    if (target?.kind !== "media") return target;
    const frame = images(owner, "target")[0];
    return { ...target, locator: { ...target.locator, frame } };
  }
  private preparingFrame<T>(
    docId: string,
    target: DocTarget | null,
    snapshot: unknown,
    work: (frames: PreparedAttachment[]) => T,
  ): Promise<T> {
    if (target?.kind !== "media") {
      if (snapshot !== undefined) throw new DocError("A media snapshot requires a media target");
      return Promise.resolve(work([]));
    }
    const input = requireObject(snapshot, "Media snapshot");
    if (input.id !== undefined || input.capture !== undefined)
      throw new DocError(
        "A media target requires its own unannotated full-frame PNG or JPEG snapshot",
      );
    return this.docs.attachments.preparing(docId, [input], work);
  }
  async source(id: string) {
    const row = this.row(id);
    return this.targets.sourceRange(row.doc_id, targetFromColumns(row));
  }
  private originalTarget(row: ThreadRow): DocTarget {
    const target = targetFromColumns(row);
    if (row.doc_kind !== "page" || target.kind !== "doc") return target;
    return row.block_id === null
      ? target
      : {
          ...target,
          pageBlock: {
            blockId: row.block_id,
            revision: row.block_revision!,
            snapshot: row.snapshot,
          },
        };
  }
  private thread(
    row: ThreadRow,
    images: DocAttachments["list"],
    anchor: DocThread["anchor"],
    claim: DocClaim | null,
  ): DocThread {
    const id = row.id;
    const target = this.withFrame(this.originalTarget(row), images, { threadId: id });
    return {
      id: row.id,
      docId: row.doc_id,
      status: row.status,
      target,
      anchor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      statusUnsent: !!row.status_unsent,
      claim,
      comments: [
        {
          id: `comment_${row.id}`,
          threadId: row.id,
          docId: row.doc_id,
          createdAt: row.created_at,
          context: docReferenceContext(target),
          target: null,
          author: authorFromRow(row),
          body: row.body,
          attachments: images({ threadId: id }),
          sentAt: row.sent_at,
          legacy: row.legacy_anchor_json === null ? null : JSON.parse(row.legacy_anchor_json),
        },
      ],
    };
  }
  private reply(row: CommentRow, images: DocAttachments["list"]): DocComment {
    const comment = commentFromRow(row);
    const owner = { commentId: row.id };
    comment.target = this.withFrame(comment.target, images, owner);
    comment.attachments = images(owner);
    return comment;
  }
  get(id: string): DocThread {
    const row = this.row(id);
    const images = this.docs.attachments.forDiscussion({ threadId: id });
    const claim = this.db
      .query<DocClaim, [string, string]>(`SELECT thread_id AS threadId,
        agent_session_id AS sessionId, claimed_at AS claimedAt, renewed_at AS renewedAt, expires_at AS expiresAt
        FROM thread_claims WHERE thread_id = ? AND expires_at > ?`)
      .get(id, this.clock());
    const thread = this.thread(row, images, this.anchors.get(id), claim);
    const replies = this.db
      .query<CommentRow, [string]>(
        "SELECT * FROM comments WHERE thread_id = ? ORDER BY created_at, rowid",
      )
      .all(id);
    for (const reply of replies) thread.comments.push(this.reply(reply, images));
    return thread;
  }
  list(id: string): DocThread[] {
    this.docs.header(id);
    const rows = this.db
      .query<ThreadRow, [string]>(`${threadSelect} WHERE t.doc_id=? ORDER BY t.created_at, t.rowid`)
      .all(id);
    if (!rows.length) return [];
    const images = this.docs.attachments.forDiscussion({ docId: id });
    const claims = new Map(this.claims(id).map((claim) => [claim.threadId, claim]));
    const anchors = this.anchors.forDocument(id);
    const threads = new Map<string, DocThread>();
    for (const row of rows) {
      threads.set(
        row.id,
        this.thread(row, images, anchors.get(row.id) ?? null, claims.get(row.id) ?? null),
      );
    }
    const replies = this.db
      .query<CommentRow, [string]>(
        "SELECT * FROM comments WHERE doc_id=? ORDER BY created_at, rowid",
      )
      .all(id);
    for (const reply of replies)
      threads.get(reply.thread_id)!.comments.push(this.reply(reply, images));
    return [...threads.values()];
  }
  private openingThread(id: string): string | null {
    if (!id.startsWith("comment_")) return null;
    const threadId = id.slice("comment_".length);
    return this.db.query("SELECT 1 FROM threads WHERE id=?").get(threadId) ? threadId : null;
  }
  comment(id: string): DocComment {
    const row = this.db.query<CommentRow, [string]>("SELECT * FROM comments WHERE id = ?").get(id);
    if (!row) {
      const opening = this.openingThread(id);
      if (opening) return this.get(opening).comments[0]!;
      const standalone = docComment(this.db, id);
      if (standalone) {
        this.docs.header(standalone.docId);
        return standalone;
      }
      throw new DocError("Comment not found", 404);
    }
    this.docs.header(row.doc_id);
    return this.reply(row, this.docs.attachments.list.bind(this.docs.attachments));
  }
  docComments(id: string): DocComment[] {
    this.docs.header(id);
    return docComments(this.db, id);
  }
  pendingComments(id: string): DocComment[] {
    return this.docComments(id).filter(
      (comment) => comment.author.role === "human" && comment.sentAt === null,
    );
  }
  hasPending(id: string): boolean {
    return this.unsent(id).length > 0 || this.pendingComments(id).length > 0;
  }
  async add(id: string, value: unknown, commit: DocCommit): Promise<DocThread> {
    const input = requireObject(value, "Thread");
    const author = this.docs.validateActor(input.actor);
    const native = await this.targets.target(id, input.target);
    const target = targetColumns(native);
    return this.preparingFrame(id, native, input.mediaSnapshot, (frames) =>
      this.docs.attachments.preparing(id, input.attachments, (images) =>
        commit(() =>
          this.db
            .transaction(() => {
              const operation = this.docs.attachments.operation(id, input, "threads", id);
              if (operation.replay) return this.get(operation.replay);
              const body = messageBody(input.body, images.length);
              const doc = this.docs.requireActive(id);
              const time = this.clock();
              const threadId = `thread_${randomUUID().replaceAll("-", "")}`;
              this.db
                .query(`INSERT INTO threads(id, doc_id, doc_kind, author, agent_session_id,
        body, target_kind, target_version_seq, target_path, locator_json, created_at, updated_at, sent_at, ever_delivered)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(
                  threadId,
                  id,
                  doc.kind,
                  author.role,
                  author.sessionId,
                  body,
                  target.target_kind,
                  target.target_version_seq,
                  target.target_path,
                  target.locator_json,
                  time,
                  time,
                  author.role === "agent" ? time : null,
                  author.role === "agent" ? 1 : 0,
                );
              if (native.kind === "doc" && native.pageBlock) {
                const block = this.docs.pages.blockAnchor(
                  id,
                  native.pageBlock.blockId,
                  native.pageBlock.snapshot ?? undefined,
                );
                this.db
                  .query("INSERT INTO page_thread_blocks VALUES(?,?,?,?)")
                  .run(threadId, block.blockId, block.revision, block.snapshot);
              }
              this.docs.attachments.replace(id, { threadId }, images);
              if (frames.length) this.docs.attachments.replace(id, { threadId }, frames, "target");
              operation.save({ threadId });
              this.touch(id, time);
              return this.get(threadId);
            })
            .immediate(),
        ),
      ),
    );
  }
  async update(id: string, value: unknown, commit: DocCommit): Promise<DocThread> {
    const input = requireObject(value, "Thread edit");
    if (input.attachments === undefined) return commit(() => this.edit(id, input));
    const row = this.row(id);
    this.editable(this.docs.validateActor(input.actor), row);
    return this.docs.attachments.preparing(row.doc_id, input.attachments, (images) =>
      commit(() => this.edit(id, input, images)),
    );
  }
  edit(id: string, value: unknown, images?: PreparedAttachment[]): DocThread {
    const input = requireObject(value, "Thread edit");
    if (input.attachments !== undefined && !images)
      throw new DocError("Image edits require prepared attachments");
    const author = this.docs.validateActor(input.actor);
    if (input.target !== undefined)
      throw new DocError("Original targets are immutable; use thread reanchor");
    return this.db
      .transaction(() => {
        const row = this.row(id);
        this.docs.requireActive(row.doc_id);
        if (input.body !== undefined || images) this.editable(author, row);
        const body = messageBody(
          input.body === undefined ? row.body : input.body,
          images?.length ?? this.docs.attachments.list({ threadId: id }).length,
        );
        const status = input.status === undefined ? row.status : input.status;
        if (status !== "open" && status !== "resolved") throw new DocError("Invalid thread status");
        if (input.status !== undefined && author.role !== "human")
          throw new DocError("Thread status is controlled by the human owner");
        const imagesChanged = images
          ? this.docs.attachments.replace(row.doc_id, { threadId: id }, images)
          : false;
        if (body === row.body && status === row.status && !imagesChanged) return this.get(id);
        const time = this.clock();
        const sentAt =
          row.author === "human" && status === "open" && (body !== row.body || imagesChanged)
            ? null
            : row.sent_at;
        const statusUnsent = row.status_unsent || (status !== row.status && row.ever_delivered);
        this.db
          .query(
            "UPDATE threads SET body = ?, status = ?, sent_at = ?, status_unsent = ?, updated_at = ? WHERE id = ?",
          )
          .run(body, status, sentAt, statusUnsent ? 1 : 0, time, id);
        if (status === "resolved")
          this.db.query("DELETE FROM thread_claims WHERE thread_id = ?").run(id);
        this.touch(row.doc_id, time);
        return this.get(id);
      })
      .immediate();
  }
  delete(id: string, actor: unknown): void {
    const author = this.docs.validateActor(actor);
    this.db
      .transaction(() => {
        const row = this.row(id);
        this.docs.requireActive(row.doc_id);
        this.editable(author, row);
        this.db.query("DELETE FROM threads WHERE id = ?").run(id);
        this.touch(row.doc_id);
      })
      .immediate();
  }
  private resolveWithReply(id: string, author: DocActor, body: string, time: string) {
    if (author.role !== "agent" || !body.trim())
      throw new DocError("Resolving a thread requires an agent reply with a text summary");
    const thread = this.get(id);
    if (thread.status !== "open") throw new DocError("Thread is already resolved", 409);
    if (hasUnsentDocThread(thread))
      throw new DocError("Cannot resolve a thread with unsent feedback", 409);
    if (thread.comments.at(-1)?.author.role !== "human")
      throw new DocError("Only a reply to the owner can resolve a thread", 409);
    if (thread.claim && thread.claim.sessionId !== author.sessionId)
      throw new DocError("Thread is already claimed by another agent", 409);
    this.db.query("UPDATE threads SET status='resolved', updated_at=? WHERE id=?").run(time, id);
    this.db.query("DELETE FROM thread_claims WHERE thread_id=?").run(id);
  }
  async addComment(id: string, value: unknown, commit: DocCommit): Promise<DocCommentResult> {
    const input = requireObject(value, "Comment");
    const author = this.docs.validateActor(input.actor);
    const original = this.row(id);
    const resolve = input.resolve === true;
    const result = (commentId: string) => {
      const reply = this.comment(commentId);
      return resolve ? { ...reply, threadResolved: true as const } : reply;
    };
    const replay = this.docs.attachments.operation(original.doc_id, input, "comment", id).replay;
    if (replay) return result(replay);
    const target =
      input.target == null ? null : await this.targets.target(original.doc_id, input.target);
    if (target?.kind === "doc" || target?.kind === "doc_summary")
      throw new DocError("A fix target must name a published version");
    if (input.reanchor !== undefined && (!target || !("path" in target)))
      throw new DocError("Re-anchoring a comment requires a native fix target");
    const context = docReferenceContext(target, this.originalTarget(original));
    const columns = target === null ? null : targetColumns(target);
    return this.preparingFrame(original.doc_id, target, input.mediaSnapshot, (frames) =>
      this.docs.attachments.preparing(original.doc_id, input.attachments, (images) =>
        commit(() =>
          this.db
            .transaction(() => {
              const threads = this.row(id);
              const operation = this.docs.attachments.operation(
                threads.doc_id,
                input,
                "comment",
                id,
              );
              if (operation.replay) return result(operation.replay);
              this.docs.requireActive(threads.doc_id);
              if (input.reanchor !== undefined && target && "path" in target)
                this.anchors.commit(id, target, author, input.reanchor, frames);
              const body = messageBody(input.body, images.length);
              const time = this.clock();
              if (resolve) this.resolveWithReply(id, author, body, time);
              const commentId = `comment_${randomUUID().replaceAll("-", "")}`;
              this.db
                .query(`INSERT INTO comments(id, thread_id, doc_id, doc_kind, author, agent_session_id,
        body, context_version_seq, context_representation, target_kind, target_version_seq,
        target_path, locator_json, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(
                  commentId,
                  id,
                  threads.doc_id,
                  threads.doc_kind,
                  author.role,
                  author.sessionId,
                  body,
                  context.versionSeq,
                  context.representation,
                  columns?.target_kind ?? null,
                  columns?.target_version_seq ?? null,
                  columns?.target_path ?? null,
                  columns?.locator_json ?? null,
                  time,
                  author.role === "agent" ? time : null,
                );
              if (author.role === "agent" && !resolve) {
                this.db
                  .query("DELETE FROM thread_claims WHERE thread_id = ? AND agent_session_id = ?")
                  .run(id, author.sessionId);
              }
              this.docs.attachments.replace(threads.doc_id, { commentId }, images);
              if (frames.length)
                this.docs.attachments.replace(threads.doc_id, { commentId }, frames, "target");
              operation.save({ commentId });
              this.touch(threads.doc_id, time);
              return result(commentId);
            })
            .immediate(),
        ),
      ),
    );
  }
  async updateComment(id: string, value: unknown, commit: DocCommit): Promise<DocComment> {
    const input = requireObject(value, "Comment edit");
    if (input.attachments === undefined) return commit(() => this.editComment(id, input));
    const comment = this.comment(id);
    this.editable(this.docs.validateActor(input.actor), {
      author: comment.author.role,
      agent_session_id: comment.author.sessionId,
    });
    return this.docs.attachments.preparing(comment.docId, input.attachments, (images) =>
      commit(() => this.editComment(id, input, images)),
    );
  }
  editComment(id: string, value: unknown, images?: PreparedAttachment[]): DocComment {
    const input = requireObject(value, "Comment edit");
    const author = this.docs.validateActor(input.actor);
    if (input.attachments !== undefined && !images)
      throw new DocError("Image edits require prepared attachments");
    if (input.target !== undefined || input.context !== undefined)
      throw new DocError("Comment references are immutable");
    if (input.status !== undefined) throw new DocError("Status belongs to a Thread");
    const opening = this.openingThread(id);
    if (opening) return this.edit(opening, input, images).comments[0]!;
    return this.db
      .transaction(() => {
        const standalone = docComment(this.db, id);
        if (standalone) {
          this.docs.requireActive(standalone.docId);
          this.editable(author, {
            author: standalone.author.role,
            agent_session_id: standalone.author.sessionId,
          });
          if (images?.length) throw new DocError("Trash Comments support text only");
          const body = messageBody(input.body === undefined ? standalone.body : input.body, 0);
          if (body === standalone.body) return standalone;
          this.db
            .query("UPDATE doc_comments SET body=?,sent_at=?,revision=revision+1 WHERE id=?")
            .run(body, standalone.author.role === "human" ? null : standalone.sentAt, id);
          this.touch(standalone.docId);
          return docComment(this.db, id)!;
        }
        const row = this.db
          .query<CommentRow, [string]>("SELECT * FROM comments WHERE id = ?")
          .get(id);
        if (!row) throw new DocError("Comment not found", 404);
        this.docs.requireActive(row.doc_id);
        this.editable(author, row);
        const body = messageBody(
          input.body === undefined ? row.body : input.body,
          images?.length ?? this.docs.attachments.list({ commentId: id }).length,
        );
        const imagesChanged = images
          ? this.docs.attachments.replace(row.doc_id, { commentId: id }, images)
          : false;
        if (body === row.body && !imagesChanged) return this.comment(id);
        this.db
          .query("UPDATE comments SET body = ?, sent_at = ? WHERE id = ?")
          .run(body, row.author === "human" ? null : row.sent_at, id);
        this.touch(row.doc_id);
        return this.comment(id);
      })
      .immediate();
  }
  claims(id: string): DocClaim[] {
    return this.db
      .query<DocClaim, [string, string]>(`SELECT thread_id AS threadId,
      agent_session_id AS sessionId, claimed_at AS claimedAt, renewed_at AS renewedAt,
      expires_at AS expiresAt FROM thread_claims WHERE thread_id IN
      (SELECT id FROM threads WHERE doc_id = ?) AND expires_at > ?`)
      .all(id, this.clock());
  }
  claim(ids: string[], sessionId: string): DocClaim[] {
    this.docs.validateActor({ role: "agent", sessionId });
    return this.db
      .transaction(() => {
        const time = this.clock();
        const expiresAt = new Date(Date.parse(time) + 60 * 60 * 1000).toISOString();
        const claims: DocClaim[] = [];
        for (const id of new Set(ids)) {
          const threads = this.get(id);
          if (threads.status !== "open")
            throw new DocError("Resolved threads cannot be claimed", 409);
          if (this.docs.header(threads.docId).state !== "active")
            throw new DocError("Doc is trashed", 409);
          if (threads.claim !== null && threads.claim.sessionId !== sessionId)
            throw new DocError("Thread is already claimed by another agent", 409);
          const claimedAt = threads.claim?.claimedAt ?? time;
          this.db
            .query(`INSERT INTO thread_claims(thread_id, agent_session_id, claimed_at, renewed_at, expires_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET agent_session_id = excluded.agent_session_id,
          claimed_at = excluded.claimed_at, renewed_at = excluded.renewed_at, expires_at = excluded.expires_at`)
            .run(id, sessionId, claimedAt, time, expiresAt);
          claims.push({ threadId: id, sessionId, claimedAt, renewedAt: time, expiresAt });
        }
        return claims;
      })
      .immediate();
  }
  release(ids: string[], sessionId: string): void {
    this.docs.validateActor({ role: "agent", sessionId });
    this.db
      .transaction(() => {
        for (const id of new Set(ids))
          this.db
            .query("DELETE FROM thread_claims WHERE thread_id = ? AND agent_session_id = ?")
            .run(id, sessionId);
      })
      .immediate();
  }

  unsent(id: string, only?: string[]): DocThread[] {
    return this.list(id).filter(
      (threads) => hasUnsentDocThread(threads) && (!only || only.includes(threads.id)),
    );
  }
  // Bind the acknowledgment to the doc, selection, and persisted revision.
  // The revision prevents edit/revert cycles from revalidating an old snapshot.
  snapshot(id: string, only?: string[]) {
    const revision = this.docs.requireActive(id).discussionRevision;
    const threads = only ? [...new Set(only)].sort() : undefined;
    const expectedFingerprint = createHash("sha256")
      .update(JSON.stringify([id, revision, threads ?? null]))
      .digest("hex");
    return {
      threads: this.unsent(id, threads),
      comments: threads ? [] : this.pendingComments(id),
      acknowledgment: { threads, expectedFingerprint },
    };
  }
  acknowledge(id: string, receipt: DocCommentAcknowledgment): DocThread[] {
    return this.db
      .transaction(() => {
        const snapshot = this.snapshot(id, receipt.threads);
        if (receipt.expectedFingerprint !== snapshot.acknowledgment.expectedFingerprint)
          throw new DocError("Thread changed; fetch it again before acknowledging", 409);
        const threads = snapshot.threads;
        const time = this.clock();
        for (const item of threads) {
          this.db
            .query(
              "UPDATE threads SET sent_at = COALESCE(sent_at, ?), ever_delivered = 1, status_unsent = 0 WHERE id = ?",
            )
            .run(time, item.id);
          for (const comment of item.comments.slice(1)) {
            if (comment.author.role === "human" && comment.sentAt === null)
              this.db.query("UPDATE comments SET sent_at = ? WHERE id = ?").run(time, comment.id);
          }
        }
        for (const comment of snapshot.comments)
          this.db.query("UPDATE doc_comments SET sent_at=? WHERE id=?").run(time, comment.id);
        if (threads.length || snapshot.comments.length) this.touch(id, time);
        return threads;
      })
      .immediate();
  }
  placements(id: string): DocPlacement[] {
    this.docs.header(id);
    type Row = {
      thread_id: string;
      doc_id: string;
      version_seq: number;
      document_path: string;
      representation: Representation;
      match_state: DocPlacement["state"];
      locator_json: string | null;
      created_at: string;
      updated_at: string;
    };
    return this.db
      .query<Row, [string]>(
        "SELECT * FROM thread_placements WHERE doc_id = ? ORDER BY version_seq, document_path, representation",
      )
      .all(id)
      .map((row) => ({
        threadId: row.thread_id,
        docId: row.doc_id,
        target: {
          kind: row.representation,
          versionSeq: row.version_seq,
          path: row.document_path,
          locator: row.locator_json === null ? null : JSON.parse(row.locator_json),
        },
        state: row.match_state,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }
}
