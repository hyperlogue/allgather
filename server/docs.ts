import { AppError, can, type Operation, operations, type Principal } from "../shared/contracts.ts";
import type { DocDelivery } from "../shared/doc-delivery.ts";
import { buildDocPrompt, commentAttachments } from "../shared/doc-prompt.ts";
import { DocError } from "../shared/doc-validation.ts";
import {
  type DocActor,
  type DocDetail,
  type DocReview,
  type DocumentWorkLink,
  docAgentIds,
} from "../shared/docs.ts";
import type { BlobStore } from "./blobs.ts";
import { DocConversations } from "./doc-conversations.ts";
import { renderDocDocument } from "./doc-document.ts";
import { DocLifecycle } from "./doc-lifecycle.ts";
import { DocNotifications } from "./doc-notifications.ts";
import { DocReviewActivity } from "./doc-review-activity.ts";
import { documentTaskLinks, openReview } from "./doc-reviews.ts";
import { DocSearch } from "./doc-search.ts";
import { type DocCommit, DocStore, type ReadmeProject } from "./doc-store.ts";
import { DocUsageStore } from "./doc-usage.ts";
import { DocWatches } from "./doc-watches.ts";
import { DocumentBatches } from "./document-batches.ts";
import type { PageEdit } from "./library-pages.ts";
import { PreviewHost } from "./preview-host.ts";
import { previewSupport } from "./preview-support.ts";
import { hasWatcherIdentity, watcherRecipient } from "./watcher-recipients.ts";
import { WorkerRecords } from "./worker-records.ts";
import type { Workspace } from "./workspace.ts";

type Input = Record<string, unknown>;
const openWork = `SELECT id FROM threads WHERE doc_id=?1 AND status='open'
      UNION SELECT t.id ${documentTaskLinks} WHERE d.doc_id=?1 AND ${openReview}`;
export class Docs {
  readonly store: DocStore;
  readonly conversations: DocConversations;
  readonly lifecycle: DocLifecycle;
  readonly search: DocSearch;
  readonly usage: DocUsageStore;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  readonly workers: WorkerRecords;
  readonly previews: PreviewHost;
  readonly batches: DocumentBatches;
  readonly notifications: DocNotifications;
  readonly watches: DocWatches;
  readonly reviewActivity: DocReviewActivity;
  constructor(
    private w: Workspace,
    readonly blobs: BlobStore,
  ) {
    const db = w.db,
      clock = () => w.now();
    this.workers = new WorkerRecords(db);
    this.store = new DocStore(
      db,
      blobs,
      renderDocDocument,
      clock,
      (id) => !!this.watches?.current(id) || !!this.notifications?.selected(id),
      undefined,
      {
        doc: (id) => !w.access.restricted || w.access.doc(id),
        project: (id) => w.access.project(id),
        session: (id) => w.access.session(id),
      },
    );
    this.conversations = new DocConversations(db, this.store, clock);
    this.lifecycle = new DocLifecycle(db, this.store, clock, this.workers, w.options.trashTtlDays);
    this.search = new DocSearch(db, this.store, this.conversations);
    this.usage = new DocUsageStore(db, this.store, clock, w.options.trashTtlDays, "UTC");
    this.previews = new PreviewHost(this.store, previewSupport);
    this.batches = new DocumentBatches(w, this);
    this.notifications = new DocNotifications(w, this);
    this.watches = new DocWatches(w, this);
    this.reviewActivity = new DocReviewActivity(w);
  }
  private workLinks(
    id: string,
    principal: Principal,
    source: "open" | "original",
  ): DocumentWorkLink[] {
    const ids =
      source === "open"
        ? openWork
        : "SELECT entity_id AS id FROM document_original_work WHERE copy_id=?1";
    const work = this.w.all<{
      id: string;
      kind: "task" | "doc_thread";
      project_id: string | null;
      deleted_at: string | null;
      label: string | null;
    }>(
      `SELECT e.id, e.kind, e.project_id, e.deleted_at,
          CASE WHEN e.deleted_at IS NOT NULL THEN e.label
            WHEN e.kind='task' THEN t.title ELSE substr(f.body,1,120) END AS label
        FROM (${ids}) ids JOIN entities e ON e.id=ids.id
        LEFT JOIN tasks t ON t.id=e.id LEFT JOIN threads f ON f.id=e.id
        WHERE e.kind IN ('task','doc_thread') ORDER BY e.id`,
      id,
    );
    return work
      .filter(
        (row) =>
          this.w.access.project(row.project_id) &&
          can(principal, row.kind === "task" ? "tasks:read" : "docs:read"),
      )
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        label:
          (row.kind === "doc_thread" && !row.deleted_at ? row.label?.slice(0, 120) : row.label) ||
          row.id,
        deleted: !!row.deleted_at,
      }));
  }
  private reviews(id: string, principal: Principal): DocReview[] {
    if (!can(principal, "tasks:read")) return [];
    const scope = this.w.access.projectSql("t.project_id");
    const rows = this.w.all<{
      taskId: string;
      docId: string;
      assignee: string;
      status: DocReview["status"];
    }>(
      `SELECT DISTINCT t.id AS taskId, d.doc_id AS docId, t.assignee,
          CASE WHEN t.closed_at IS NULL THEN 'open' ELSE 'approved' END AS status
       ${documentTaskLinks}
       WHERE d.doc_id=? AND ${scope.sql} AND (
         (t.assignee IS NOT NULL AND ${openReview})
         OR (t.is_done=1 AND d.doc_id=(
           SELECT COALESCE(json_extract(o.details,'$.approve_doc_id'), legacy.doc_id)
           FROM audit_events a JOIN audit_operations o ON o.id=a.operation_id
           LEFT JOIN doc_entities legacy ON legacy.entity_id=json_extract(o.details,'$.approve_version_id')
           WHERE a.task_id=t.id AND a.entity_type='tasks' AND o.operation='tasks_resolve'
           ORDER BY a.sequence DESC LIMIT 1)))
       ORDER BY t.created_at DESC, t.id`,
      id,
      ...scope.args,
    );
    const reviews: DocReview[] = [];
    for (const row of rows) {
      const assignee: DocReview["assignee"] =
        row.status === "approved" ? { kind: "owner", id: "owner" } : JSON.parse(row.assignee);
      let label: string | null | undefined;
      if (assignee.kind === "session") {
        if (!can(principal, "sessions:read") || !this.w.access.session(assignee.id)) continue;
        assignee.id = this.w.sessions.resolve(assignee.id);
        label = this.w.one<{ label: string | null }>(
          "SELECT label FROM agent_sessions WHERE id=?",
          assignee.id,
        )?.label;
      } else if (assignee.kind === "role") {
        if (!this.w.access.project(null)) continue;
        label = this.w.sessions.role(assignee.id).name;
      }
      reviews.push({ ...row, assignee, ...(label && { label }) });
    }
    return reviews;
  }
  detail(id: string, principal?: Principal): DocDetail & { delivery: DocDelivery | null } {
    const detail: DocDetail & { delivery: DocDelivery | null } = {
      ...this.store.get(id),
      trashRetentionDays: this.usage.ttlDays,
      versions: this.store.versions(id),
      threads: this.conversations.list(id),
      placements: this.conversations.placements(id),
      events: this.lifecycle.events(id),
      delivery: this.notifications.latest(id),
    };
    if (detail.kind === "page") detail.pageRevisions = this.store.pages.revisions(id) ?? undefined;
    if (principal) {
      detail.reviews = this.reviews(id, principal);
      detail.ownerReviews = detail.reviews
        .filter((r) => r.status === "open" && r.assignee.kind === "owner")
        .map(({ taskId, docId }) => ({ taskId, docId }));
      detail.openWork = this.workLinks(id, principal, "open");
      detail.originalWork = this.workLinks(id, principal, "original");
    }
    const reviews = this.reviewActivity.current(id, detail.threads);
    if (reviews.length) {
      detail.reviewActivity = reviews;
      detail.working = true;
    }
    detail.agentLabels = this.store.sessionLabels(docAgentIds(detail));
    return detail;
  }
  private actor(p: Principal, a: Input): DocActor {
    const op = this.w.identify(p, a);
    if (op.kind === "user") return { role: "human", sessionId: null };
    if (!op.session_id)
      throw new AppError("session_required", "Doc mutations by an agent require session_id");
    return { role: "agent", sessionId: op.session_id };
  }
  private recipient(p: Principal, a: Input, actor: DocActor) {
    if (actor.sessionId && hasWatcherIdentity(a))
      throw new AppError("invalid_input", "Session batches cannot also name a watcher", 400);
    return actor.sessionId ?? watcherRecipient(p, a);
  }
  createProjectReadme(project: ReadmeProject, sessionId: string | null) {
    const page = this.store.createProjectReadme(
      project,
      sessionId ? { role: "agent", sessionId } : { role: "human", sessionId: null },
    );
    this.register(page);
  }
  backfillProjectReadmes() {
    this.w.db
      .transaction(() => {
        const projects = this.w.all<ReadmeProject>(
          `SELECT id,name,body,created_at FROM projects
         WHERE NOT EXISTS (SELECT 1 FROM project_readmes WHERE project_id=projects.id)`,
        );
        for (const project of projects) this.createProjectReadme(project, null);
      })
      .immediate();
  }
  private register(value: unknown) {
    if (Array.isArray(value)) {
      for (const item of value) this.register(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const v = value as Input;
    const doc =
      typeof v.docId === "string"
        ? v.docId
        : typeof v.id === "string" && "nextSeq" in v
          ? v.id
          : null;
    if (doc) {
      const root = this.store.header(doc);
      const entity = this.w.graph.ensure(root.id, "doc", root.projectId);
      this.w.run("INSERT OR IGNORE INTO doc_entities VALUES(?,?)", root.id, root.id);
      if (entity.project_id !== root.projectId)
        this.w.run(
          "UPDATE entities SET project_id=? WHERE id IN (SELECT entity_id FROM doc_entities WHERE doc_id=?)",
          root.projectId,
          root.id,
        );
      const id =
        "seq" in v && "publishedAt" in v
          ? `${doc}@${v.seq}`
          : typeof v.id === "string"
            ? v.id
            : null;
      const kind =
        "seq" in v && "publishedAt" in v
          ? "doc_version"
          : "comments" in v
            ? "doc_thread"
            : "body" in v
              ? "doc_comment"
              : id === root.id
                ? "doc"
                : null;
      if (id && kind) {
        this.w.graph.ensure(id, kind, root.projectId);
        this.w.run("INSERT OR IGNORE INTO doc_entities VALUES(?,?)", id, root.id);
      }
    }
    if (Array.isArray(v.comments)) this.register("status" in v ? v.comments[0] : v.comments);
    if (v.comment) this.register(v.comment);
    if (v.event && typeof v.event === "object") this.register(v.event);
  }
  private taskLink(a: Input, value: unknown, p: Principal) {
    if (!a.task_id) return;
    if (!can(p, "tasks:write") || !can(p, "tasks:read"))
      throw new AppError("forbidden", "Task evidence links require task read/write access", 403);
    this.w.task(String(a.task_id));
    const v = value as Input;
    const target = v.docId && v.seq ? `${v.docId}@${v.seq}` : String(v.id);
    this.w.graph.add("originated_from", target, String(a.task_id));
  }
  async run(name: Operation, input: unknown, p: Principal): Promise<unknown> {
    const definition = operations[name];
    if (!can(p, definition.scope))
      throw new AppError("forbidden", `Scope ${definition.scope} is required`, 403);
    const parsed = definition.schema.safeParse(input);
    if (!parsed.success)
      throw new AppError("invalid_input", "Invalid doc request", 400, parsed.error.flatten());
    const a = parsed.data as Input;
    this.w.access.inputs(name, a);
    try {
      if (!definition.write) return await this.read(name, a, p);
      const publishing =
        name === "docs_publish" ||
        name === "docs_upload" ||
        (name === "docs_create" && a.kind !== "page");
      if (
        publishing &&
        (p.inlet === "browser" ||
          !p.scopes.includes("docs:publish") ||
          this.actor(p, a).role !== "agent")
      )
        throw new AppError(
          "agent_publication_required",
          "Doc publication requires an agent session with an explicit docs:publish grant",
          403,
        );
      if (name === "docs_upload") {
        const bytes = Buffer.from(String(a.data), "base64");
        if (bytes.toString("base64") !== a.data)
          throw new AppError("invalid_input", "Upload data must be canonical base64");
        return await this.store.upload(String(a.doc_id), p.id, bytes);
      }
      const actor = this.actor(p, a);
      if (a.task_id && (!can(p, "tasks:read") || !can(p, "tasks:write")))
        throw new AppError("forbidden", "Task evidence links require task read/write access", 403);
      if (
        name === "doc_threads_edit" &&
        (a.input as Input).status !== undefined &&
        (p.inlet === "mcp" || !can(p, "admin"))
      )
        throw new AppError("forbidden", "Only the owner may change thread status directly", 403);
      const resolveWithReply = name === "doc_comments_add" && (a.input as Input).resolve;
      if (resolveWithReply !== undefined && typeof resolveWithReply !== "boolean")
        throw new AppError("invalid_input", "resolve must be a boolean", 400);
      const autoListen =
        p.inlet !== "mcp" &&
        a.listen !== false &&
        actor.role === "agent" &&
        can(p, "docs:notify") &&
        can(p, "docs:read");
      let committed = false;
      let applied = false;
      const commit = <T>(work: (projectId: string | null) => T): T => {
        if (committed) throw new Error("Doc operation attempted multiple independent commits");
        const result = this.w.execute(name, input, p, (projectId) => {
          if (
            resolveWithReply &&
            (actor.role !== "agent" ||
              (!can(p, "docs:manage") &&
                !this.batches.mayResolve(String(a.thread_id), actor.sessionId, p.id)))
          )
            throw new AppError(
              "forbidden",
              "Resolving with a reply requires docs:manage or an agent who fetched the latest feedback sent by a document manager",
              403,
            );
          applied = true;
          const result = work(projectId) ?? null;
          this.register(result);
          if (name === "docs_publish" && autoListen)
            this.notifications.subscribe(
              String(a.doc_id),
              actor,
              p,
              "fallback",
              String(a.operation_key),
            );
          if (name === "docs_create" || name === "docs_publish") this.taskLink(a, result, p);
          return result;
        }) as T;
        committed = true;
        return result;
      };
      let value: unknown;
      if (name === "docs_trash" || name === "docs_keep_latest") {
        const keepLatest = name === "docs_keep_latest";
        if (keepLatest && !can(p, "docs:contribute"))
          throw new AppError(
            "forbidden",
            "Creating a replacement requires document creation access",
            403,
          );
        const id = String(a.doc_id),
          prepared = this.lifecycle.prepare(id, {
            actor,
            event: "trashed",
            operationKey: a.operation_key,
            ...(a.comment ? { comment: { body: a.comment } } : {}),
          });
        value = commit(() => {
          let copy = null;
          if (keepLatest) {
            const source = this.store.get(id);
            let seq = Number(a.expected_seq);
            if (seq !== (source.latestVersion?.seq ?? 0))
              throw new AppError("version_changed", "The latest version changed", 409);
            if (source.kind === "page") {
              const revisions = this.store.pages.revisions(id)!;
              if (a.expected_revision !== revisions.current)
                throw new AppError(
                  "revision_conflict",
                  `Page is now at revision ${revisions.current}`,
                  409,
                  { revision: revisions.current },
                );
              if (a.snapshot_current) {
                const snapshot = this.store.pages.snapshot(
                  id,
                  revisions.current,
                  actor,
                  `keep:${a.operation_key}`,
                );
                this.register(snapshot);
                seq = snapshot.seq;
              }
            } else if (a.snapshot_current || a.expected_revision !== undefined) {
              throw new AppError("invalid_input", "Only Pages have working revisions");
            }
            if (!seq)
              throw new AppError(
                "no_version",
                "Choose a saved version or take the first Page snapshot",
                409,
              );
            copy = this.store.copyLatest(id, seq, actor, String(a.operation_key));
            this.register(copy);
            this.register(this.store.version(copy.id, 1));
            this.w.graph.add("originated_from", `${copy.id}@1`, `${id}@${seq}`);
            this.w.run(
              `INSERT INTO document_original_work SELECT ?2, id FROM (${openWork})`,
              id,
              copy.id,
            );
          }
          const notice = prepared.notification;
          const notification = notice
            ? this.notifications.trash(id, { id: notice.lifecycleEventId, comment: notice.comment })
            : { state: "none" };
          this.notifications.cancelQueuedFeedback(id);
          const result = prepared.commit();
          this.w.run(
            "UPDATE doc_deliveries SET state='stopped' WHERE batch_id IN (SELECT id FROM doc_batches WHERE doc_id=?) AND state!='acknowledged'",
            id,
          );
          return { ...result, notification, ...(copy && { replacementId: copy.id }) };
        });
      } else if (
        [
          "docs_publish",
          "doc_threads_add",
          "doc_threads_edit",
          "doc_comments_add",
          "doc_comments_edit",
          "doc_threads_reanchor",
        ].includes(name)
      ) {
        value = await this.asyncWrite(name, a, actor, commit, p);
        if (!committed) value = commit(() => value);
      } else {
        value = commit((projectId) => this.write(name, a, actor, p, projectId));
      }
      if (name === "docs_delete") this.previews.revokeDoc(String(a.doc_id));
      if (name === "docs_gc" && !(a.input as Input).dryRun) await this.collectBlobs();
      if (applied) {
        if (name === "docs_trash" || name === "docs_keep_latest" || name === "docs_delete")
          this.reviewActivity.clear(String(a.doc_id));
        if (name === "doc_threads_release" && actor.sessionId)
          this.reviewActivity.release(a.thread_ids as string[], actor.sessionId);
        if (
          resolveWithReply ||
          name === "doc_threads_delete" ||
          (name === "doc_threads_edit" && (a.input as Input).status === "resolved")
        )
          this.reviewActivity.release([String(a.thread_id)]);
        else if (name === "doc_comments_add" && actor.sessionId)
          this.reviewActivity.release([String(a.thread_id)], actor.sessionId);
        this.watches.changed(name, a, actor);
      }
      const listenWarning =
        actor.sessionId && (name === "docs_listen" || (name === "docs_publish" && autoListen))
          ? this.notifications.pushWarning(actor.sessionId)
          : null;
      return listenWarning && value && typeof value === "object"
        ? { ...value, listen_warning: listenWarning }
        : value;
    } catch (e) {
      if (e instanceof DocError)
        throw new AppError(
          e.code ??
            (e.status === 409 ? "doc_conflict" : e.status === 404 ? "not_found" : "invalid_doc"),
          e.message,
          e.status,
        );
      throw e;
    }
  }
  discussion(id: string, history: boolean, only?: string[]) {
    const result = history
      ? { threads: this.conversations.list(id), comments: this.conversations.docComments(id) }
      : this.conversations.snapshot(id, only);
    return {
      ...result,
      text: buildDocPrompt(this.store.promptInfo(id), result.threads, !history, result.comments),
      itemCount: result.threads.length + result.comments.length,
      attachments: commentAttachments(result.threads, !history),
    };
  }
  private read(name: Operation, a: Input, p: Principal): unknown {
    const id = String(a.doc_id);
    const filter = {
      tag: a.tag as string | undefined,
      tag_prefix: a.tag_prefix as string | undefined,
      untagged: a.untagged === true,
    };
    if (name === "docs_tags")
      return this.store.tags.branches(String(a.branch ?? ""), this.w.projectScope(a), (project) =>
        this.w.access.project(project),
      );
    if (name === "docs_list")
      return this.w.page(
        this.store.list({
          ...filter,
          state: a.state as "active" | "trashed" | undefined,
          kind: a.kind as "files" | "html" | "diff" | "page" | undefined,
          projectIds: this.w.projectScope(a) ?? undefined,
          meta: a.meta as Record<string, string> | undefined,
        }),
        a,
      );
    if (name === "docs_page_get")
      return this.store.pages.read(
        id,
        a.version_seq as number | undefined,
        a.vector as string | undefined,
      );
    if (name === "docs_get") return this.detail(id, p);
    if (name === "docs_files") return this.store.files(id, Number(a.version_seq));
    if (name === "docs_read_file")
      return this.readLines(
        id,
        Number(a.version_seq),
        String(a.path),
        Number(a.start_line),
        Number(a.limit),
      );
    if (name === "doc_comments_get") return this.conversations.comment(String(a.comment_id));
    if (name === "doc_comments_fetch") {
      const only = a.threads as string[] | undefined;
      const result = a.view
        ? this.discussion(id, a.view === "history", only)
        : this.conversations.snapshot(id, only);
      const session = this.w.identify(p, a).session_id;
      if (session && this.store.header(id).state === "active")
        this.reviewActivity.fetched(
          id,
          session,
          result.threads,
          a.view === "history" ? [] : result.comments,
        );
      return result;
    }
    if (name === "docs_recipients")
      return this.batches.recipients(id, a.version_seq as number | undefined);
    if (name === "docs_deliveries") return this.batches.status(id);
    if (name === "docs_batch_fetch")
      return this.batches.fetch(
        id,
        a.batch_id as string | undefined,
        this.recipient(p, a, this.actor(p, a)),
        p,
      );
    if (name === "docs_watchers") return this.notifications.watchers(id);
    if (name === "docs_viewed") return this.store.viewed(id);
    if (name === "docs_usage") {
      this.w.access.require(this.w.access.global());
      return this.usage.stat(a.window as "daily" | "weekly");
    }
    if (name === "docs_search")
      return this.search.search({
        ...filter,
        q: String(a.query),
        projects: this.w.projectScope(a) ?? undefined,
        kind: a.kind as "files" | "html" | "diff" | "page" | undefined,
        state: a.state as "active" | "trashed" | undefined,
        history: a.history as "latest" | "all",
        type: a.type as "all" | "content" | "conversation",
        attention: !!a.attention,
        offset: Number(a.cursor),
        limit: Number(a.limit),
      });
    throw new AppError("not_found", "Unknown doc query", 404);
  }
  private async readLines(id: string, seq: number, path: string, start: number, limit: number) {
    const file = this.store.file(id, seq, path);
    if (file.byteLength > 4 * 1024 * 1024)
      throw new AppError("source_limit", "Use the CLI download command for files over 4 MiB", 413);
    const bytes = await this.store.readFile(id, seq, path);
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new AppError("binary_file", "This file is not UTF-8 text; download its original bytes");
    }
    const lines = content.split("\n");
    return {
      path,
      version_seq: seq,
      start_line: start,
      total_lines: lines.length,
      lines: lines.slice(start - 1, start - 1 + limit),
    };
  }
  private asyncWrite(name: Operation, a: Input, actor: DocActor, commit: DocCommit, p: Principal) {
    const input = { ...((a.input as Input) ?? {}), actor, operationKey: a.operation_key };
    switch (name) {
      case "docs_publish":
        return this.store.publish(
          String(a.doc_id),
          {
            actor,
            expectedSeq: a.expected_seq,
            publicationKey: a.operation_key,
            content: a.content,
            label: a.label,
            summary: a.summary,
            provenance: a.provenance,
          },
          commit,
          p.id,
        );
      case "doc_threads_add":
        return this.conversations.add(String(a.doc_id), input, commit);
      case "doc_threads_edit":
        return this.conversations.update(String(a.thread_id), input, commit);
      case "doc_comments_add":
        return this.conversations.addComment(String(a.thread_id), input, commit);
      case "doc_comments_edit":
        return this.conversations.updateComment(String(a.comment_id), input, commit);
      case "doc_threads_reanchor":
        return this.conversations.anchors.reanchor(String(a.doc_id), input, commit);
      default:
        throw new AppError("not_found", "Unknown asynchronous doc mutation", 404);
    }
  }
  private write(
    name: Operation,
    a: Input,
    actor: DocActor,
    p: Principal,
    projectId: string | null,
  ): unknown {
    const id = String(a.doc_id);
    switch (name) {
      case "docs_page_edit":
        return this.store.pages.edit(id, Number(a.expected_revision), a.edits as PageEdit[]);
      case "docs_page_sync":
        if (p.inlet !== "browser" || actor.role !== "human")
          throw new AppError("forbidden", "Agents must submit a revision-checked batch", 403);
        return this.store.pages.sync(id, String(a.update));
      case "docs_snapshot":
        return this.store.pages.snapshot(
          id,
          Number(a.expected_revision),
          actor,
          String(a.operation_key),
          a.label as string | undefined,
        );
      case "docs_restore_snapshot":
        return this.store.pages.restore(id, Number(a.expected_revision), Number(a.version_seq));
      case "docs_tag":
        this.store.requireActive(id);
        this.store.tags.set(id, String(a.tag), a.assigned === true);
        return this.store.get(id);
      case "docs_create":
        return this.store.create({
          kind: a.kind,
          title: a.title,
          tags: a.tags,
          meta: a.meta,
          actor,
          projectId,
          remoteUrl: a.remote_url,
        });
      case "docs_edit":
        return this.store.edit(id, a.input);
      case "docs_delete":
        this.notifications.cancelQueued(id, "Doc deleted before notification dispatch");
        this.store.delete(id);
        return { deleted: true, id };
      case "docs_restore":
        return {
          ...this.lifecycle
            .prepare(id, {
              actor,
              event: "restored",
              operationKey: a.operation_key,
            })
            .commit(),
          notification: { state: "none" },
        };
      case "docs_listen":
        return this.notifications.subscribe(
          id,
          actor,
          p,
          a.mode as "explicit" | "fallback",
          String(a.operation_key),
        );
      case "docs_unlisten":
        return this.notifications.unlisten(id, actor);
      case "docs_batch_ack":
        return this.batches.ack(id, String(a.batch_id), this.recipient(p, a, actor), p);
      case "docs_retry_delivery":
        return this.batches.retry(id, String(a.batch_id), String(a.recipient));
      case "docs_submit":
        return this.batches.send(id, a.recipients as string[], a.direct_push === true);
      case "doc_threads_delete":
        this.conversations.delete(String(a.thread_id), actor);
        return { deleted: true, id: a.thread_id };
      case "doc_threads_claim":
        if (actor.role !== "agent")
          throw new AppError("agent_required", "Review claims belong to agent sessions");
        return this.conversations.claim(a.thread_ids as string[], actor.sessionId);
      case "doc_threads_release":
        if (actor.role !== "agent")
          throw new AppError("agent_required", "Review claims belong to agent sessions");
        this.conversations.release(a.thread_ids as string[], actor.sessionId);
        return { released: a.thread_ids };
      case "docs_gc":
        return this.usage.gc(a.input);
      case "docs_mark_viewed":
        this.store.setViewed(id, a.input);
        return { updated: true };
      default:
        throw new AppError("not_found", "Unknown doc mutation", 404);
    }
  }
  start(intervalMs = 10 * 60 * 1000) {
    this.store.orphaned = true;
    this.sweeper = setInterval(() => {
      this.sweep().catch((error) =>
        console.error("Library sweep failed", error instanceof Error ? error.message : error),
      );
    }, intervalMs);
    this.sweeper.unref();
  }
  stop() {
    this.reviewActivity.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
  async sweep() {
    const expired = this.w.all<{ id: string; trashed_at: string; purge_after: string }>(
      "SELECT id,trashed_at,purge_after FROM docs WHERE state='trashed' AND purge_after <= ? ORDER BY purge_after,id LIMIT 100",
      this.w.now(),
    );
    const failures: Error[] = [];
    for (const row of expired) {
      try {
        this.w.execute(
          "docs_delete",
          {
            doc_id: row.id,
            operator_kind: "user",
            operation_key: `retention:${row.id}:${row.purge_after}`,
          },
          { id: "library-retention", kind: "owner", scopes: ["docs:purge"] },
          () => {
            if (
              !this.w.one(
                "SELECT 1 FROM docs WHERE id=? AND state='trashed' AND trashed_at=? AND purge_after=? AND purge_after<=?",
                row.id,
                row.trashed_at,
                row.purge_after,
                this.w.now(),
              )
            )
              return { deleted: false, id: row.id };
            this.store.delete(row.id);
            return { deleted: true, id: row.id };
          },
        );
        this.previews.revokeDoc(row.id);
      } catch (error) {
        failures.push(
          new Error(`${row.id}: ${error instanceof Error ? error.message : String(error)}`, {
            cause: error,
          }),
        );
      }
    }
    if (expired.length) this.store.orphaned = true;
    await this.sweepUploads();
    if (failures.length)
      throw new AggregateError(
        failures,
        `Trash purge failed for ${failures.map((failure) => failure.message).join("; ")}`,
      );
  }
  async sweepUploads() {
    const expired = this.w.run(
      "DELETE FROM doc_uploads WHERE expires_at <= ?",
      this.w.now(),
    ).changes;
    if (!expired && !this.store.orphaned) return 0;
    this.store.orphaned = false;
    return this.collectBlobs();
  }
  async collectBlobs() {
    return this.blobs.collect(() => {
      this.w.run("DELETE FROM doc_uploads WHERE expires_at <= ?", this.w.now());
      const roots = `SELECT blob_hash hash FROM doc_uploads UNION SELECT blob_hash FROM doc_version_files UNION SELECT rendered_blob_hash FROM doc_version_files WHERE rendered_blob_hash IS NOT NULL UNION SELECT blob_hash FROM message_attachments UNION SELECT blob_hash FROM thread_anchor_frames UNION SELECT blob_hash FROM session_assets`;
      const live = new Set(this.w.all<{ hash: string }>(roots).map((r) => r.hash));
      this.w.run(`DELETE FROM blobs WHERE hash NOT IN (${roots})`);
      return live;
    });
  }
}
