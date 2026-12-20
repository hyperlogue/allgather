import { AppError, can, type Principal } from "../shared/contracts.ts";
import { buildDocPrompt, commentAttachments } from "../shared/doc-prompt.ts";
import type { Docs } from "./docs.ts";
import { isWatcherRecipient } from "./watcher-recipients.ts";
import { uid, type Workspace } from "./workspace.ts";

type Delivery = {
  batch_id: string;
  session_id: string;
  principal: string;
  state: string;
  notification_id: string | null;
  transport: string | null;
};
export class DocumentBatches {
  constructor(
    private w: Workspace,
    private docs: Docs,
  ) {}
  next(id: string, session: string, principal: string) {
    return this.w.one<{ batch_id: string }>(
      "SELECT r.batch_id FROM doc_deliveries r JOIN doc_batches b ON b.id=r.batch_id WHERE b.doc_id=? AND r.session_id=? AND r.principal=? AND r.state IN ('queued','fetched') ORDER BY b.created_at,b.id LIMIT 1",
      id,
      session,
      principal,
    );
  }
  mayResolve(threadId: string, session: string, principal: string) {
    return !!this.w.one(
      `WITH latest AS (
        SELECT b.id, json_extract(b.snapshot, '$.allowRecipientResolution') AS allowed FROM doc_batches b
        WHERE b.doc_id=(SELECT doc_id FROM threads WHERE id=?)
          AND EXISTS (SELECT 1 FROM json_each(b.snapshot, '$.threads') t WHERE json_extract(t.value, '$.id')=?)
        ORDER BY b.rowid DESC LIMIT 1
      )
      SELECT 1 FROM latest JOIN doc_deliveries d ON d.batch_id=latest.id
      WHERE latest.allowed=1 AND d.session_id=? AND d.principal=? AND d.state IN ('fetched','acknowledged')`,
      threadId,
      threadId,
      session,
      principal,
    );
  }
  recipients(id: string, seq?: number) {
    const doc = this.docs.store.get(id);
    const publishers = this.docs.store.versions(id);
    const selected = seq ? publishers.find((v) => v.seq === seq) : publishers.at(-1);
    const sessions = this.w.all<{ id: string; label: string | null; in_project: number }>(
      "SELECT id,label,EXISTS(SELECT 1 FROM session_projects p JOIN session_members m ON m.member_id=p.session_id WHERE m.session_id=s.id AND p.project_id=?1)=(?1 IS NOT NULL) in_project FROM agent_sessions s",
      doc.projectId,
    );
    const registrations = this.docs.notifications.watchers(id);
    const candidates = [];
    for (const session of sessions) {
      if (!this.w.access.session(session.id)) continue;
      const registration = registrations.find((r) => r.actor.sessionId === session.id);
      if (
        registration?.kind === "listen" &&
        !this.docs.notifications.authorized(
          this.docs.workers.get(registration.id)!.principal,
          id,
          session.id,
          this.docs.workers.get(registration.id)?.subscription.grantId,
        )
      )
        continue;
      if (!registration && !session.in_project) continue;
      const version = publishers.findLast((v) => v.publishedBy.sessionId === session.id),
        ready = registration?.connectionState === "connected";
      const contribution = this.w.one<{ at: string }>(
        "SELECT max(at) at FROM (SELECT created_at at FROM threads WHERE doc_id=?1 AND agent_session_id=?2 UNION ALL SELECT created_at FROM comments WHERE doc_id=?1 AND agent_session_id=?2)",
        id,
        session.id,
      )?.at;
      const assigned = this.w.one<{ at: string }>(
        "SELECT max(t.updated_at) at FROM tasks t JOIN relations r ON (t.id=r.source_id OR t.id=r.target_id) JOIN doc_entities a ON a.entity_id=CASE WHEN t.id=r.source_id THEN r.target_id ELSE r.source_id END WHERE a.doc_id=? AND json_extract(t.assignee,'$.id')=? AND json_extract(t.assignee,'$.kind')='session' AND t.closed_at IS NULL AND " +
          this.w.access.projectSql("t.project_id").sql,
        id,
        session.id,
        ...this.w.access.projectSql("t.project_id").args,
      )?.at;
      candidates.push({
        session_id: session.id,
        label: session.label ?? session.id,
        ready,
        direct_push:
          registration?.kind === "watch"
            ? !!this.pushRegistration(id, session.id)
            : !!ready && registration?.kind === "listen",
        selected: !!ready && selected?.publishedBy.sessionId === session.id,
        reason: version
          ? `Published v${version.seq}`
          : contribution
            ? "Contributed to discussion"
            : assigned
              ? "Assigned to linked work"
              : null,
        availability: ready
          ? registration.kind === "watch"
            ? "Background watch running"
            : "Direct push ready"
          : (registration?.error ?? "Waiting for watch"),
        rank: version || contribution ? 0 : assigned ? 1 : 2,
        activity:
          [version?.publishedAt ?? "", contribution ?? "", assigned ?? ""].sort().at(-1) ?? "",
      });
    }
    for (const watch of this.docs.watches.all(id)) {
      if (!isWatcherRecipient(watch.recipient) || !this.watching(id, watch.recipient)) continue;
      candidates.push({
        session_id: watch.recipient,
        label: watch.info.label ?? watch.recipient,
        ready: true,
        direct_push: false,
        selected: false,
        reason: null,
        availability: "Background watch running",
        rank: 2,
        activity: "",
      });
    }
    return candidates.sort(
      (a, b) =>
        Number(b.ready) - Number(a.ready) ||
        a.rank - b.rank ||
        b.activity.localeCompare(a.activity) ||
        a.label.localeCompare(b.label) ||
        a.session_id.localeCompare(b.session_id),
    );
  }
  private watching(id: string, recipient: string) {
    const watch = this.docs.watches.current(id, recipient);
    return watch &&
      this.w.access.run(
        watch.principal,
        (current) =>
          current.scopes.some((s) => s === "admin" || s === "docs:notify") &&
          current.scopes.some((s) => s === "admin" || s === "docs:read") &&
          this.w.access.doc(id) &&
          (isWatcherRecipient(recipient) || this.w.access.session(recipient)),
      )
      ? watch
      : null;
  }
  private pushRegistration(id: string, session: string) {
    const registered = this.docs.notifications.selected(id, session);
    return registered &&
      this.docs.notifications.authorized(
        registered.principal,
        id,
        session,
        registered.subscription.grantId,
      ) &&
      this.docs.notifications.target(session)
      ? registered
      : null;
  }
  private route(id: string, session: string, directPush = false) {
    const watcher = isWatcherRecipient(session);
    if (!watcher) this.w.access.require(this.w.access.session(session));
    const watch = !directPush && this.watching(id, session);
    if (watch) return { principal: watch.principal.id, watch: true };
    const registered = watcher ? null : this.pushRegistration(id, session);
    if (registered) return { principal: registered.principal, watch: false };
    throw new AppError(
      "recipient_unavailable",
      "The selected session needs an active watch or an authorized push connection",
      409,
    );
  }
  send(id: string, sessions: string[], directPush = false) {
    const detail = this.docs.store.promptInfo(id);
    const snapshot = this.docs.conversations.snapshot(id);
    if (!snapshot.threads.length && !snapshot.comments.length)
      throw new AppError("empty_batch", "There are no unsent comments", 409);
    const batch = uid("batch");
    const content = {
      allowRecipientResolution: can(this.w.principal, "docs:manage"),
      text: buildDocPrompt(detail, snapshot.threads, true, snapshot.comments),
      threads: snapshot.threads,
      comments: snapshot.comments,
      attachments: commentAttachments(snapshot.threads, true),
      itemCount: snapshot.threads.length + snapshot.comments.length,
    };
    this.w.run(
      "INSERT INTO doc_batches VALUES(?,?,?,?)",
      batch,
      id,
      JSON.stringify(content),
      this.w.now(),
    );
    const deliveries = [];
    const recipients = sessions.map((session) =>
      isWatcherRecipient(session) ? session : this.w.sessions.resolve(session),
    );
    for (const session of new Set(recipients)) {
      const route = this.route(id, session, directPush);
      const delivery = route.watch ? null : this.docs.notifications.enqueue(id, session, batch);
      deliveries.push({ session, ...delivery });
      this.w.run(
        "INSERT INTO doc_deliveries VALUES(?,?,?,'queued',?)",
        batch,
        session,
        route.principal,
        delivery && "notification_id" in delivery ? (delivery.notification_id ?? null) : null,
      );
    }
    this.docs.conversations.acknowledge(id, snapshot.acknowledgment);
    return {
      batch_id: batch,
      deliveries,
      notification: { ...(deliveries.length === 1 ? deliveries[0] : {}), state: "queued" },
    };
  }
  private own(id: string, batch: string | undefined, recipient: string | null, p: Principal) {
    this.docs.store.requireActive(id);
    if (!recipient)
      throw new AppError(
        "agent_required",
        "A batch belongs to an authenticated recipient session or watcher",
        403,
      );
    const row = this.w.one<{ id: string; snapshot: string; state: string }>(
      "SELECT b.id,b.snapshot,r.state FROM doc_batches b JOIN doc_deliveries r ON b.id=r.batch_id WHERE b.doc_id=? AND b.id=? AND r.principal=? AND r.session_id=?",
      id,
      batch ?? this.next(id, recipient, p.id)?.batch_id ?? "",
      p.id,
      recipient,
    );
    if (!row) throw new AppError("not_found", "No discussion batch for this session", 404);
    return row;
  }
  fetch(id: string, batch: string | undefined, recipient: string | null, p: Principal) {
    const row = this.own(id, batch, recipient, p);
    this.w.run(
      "UPDATE doc_deliveries SET state='fetched' WHERE batch_id=? AND session_id=? AND state='queued'",
      row.id,
      recipient,
    );
    const snapshot = JSON.parse(row.snapshot);
    if (recipient && !isWatcherRecipient(recipient) && row.state !== "acknowledged")
      this.docs.reviewActivity.fetched(id, recipient, snapshot.threads, snapshot.comments);
    return { batch_id: row.id, ...snapshot };
  }
  ack(id: string, batch: string, recipient: string | null, p: Principal) {
    const row = this.own(id, batch, recipient, p);
    if (!["fetched", "acknowledged"].includes(row.state))
      throw new AppError("fetch_required", "Fetch this batch before acknowledging it", 409);
    this.w.run(
      "UPDATE doc_deliveries SET state='acknowledged' WHERE batch_id=? AND session_id=?",
      batch,
      recipient,
    );
    return { batch_id: batch, acknowledged: true };
  }
  private rows(id: string) {
    this.docs.store.get(id);
    return this.w
      .all<Delivery>(
        "SELECT r.*,n.state transport FROM doc_deliveries r JOIN doc_batches b ON b.id=r.batch_id LEFT JOIN doc_notifications n ON n.id=r.notification_id WHERE b.doc_id=? ORDER BY b.created_at DESC,r.session_id",
        id,
      )
      .filter((r) => isWatcherRecipient(r.session_id) || this.w.access.session(r.session_id));
  }
  status(id: string) {
    return [
      ...this.docs.notifications.trashNotices(id),
      ...this.rows(id).map((r) => ({
        batch_id: r.batch_id,
        session_id: r.session_id,
        state:
          r.state === "acknowledged"
            ? "acknowledged"
            : r.state === "stopped"
              ? "stopped"
              : r.state === "fetched" || r.transport === "sent"
                ? "dispatched"
                : r.transport === "unknown"
                  ? "unconfirmed"
                  : r.transport === "failed"
                    ? "failed"
                    : "queued",
      })),
    ];
  }
  retry(id: string, batch: string, session: string) {
    if (!isWatcherRecipient(session)) this.w.access.require(this.w.access.session(session));
    if (batch.startsWith("event_"))
      return this.docs.notifications.sendTrashNotice(id, batch, session, true);
    this.docs.store.requireActive(id);
    const row = this.rows(id).find((r) => r.batch_id === batch && r.session_id === session);
    if (!row || row.transport !== "failed" || row.state !== "queued")
      throw new AppError(
        "retry_unavailable",
        "Only definitively failed deliveries can be retried",
        409,
      );
    const route = this.route(id, session);
    if (route.principal !== row.principal)
      throw new AppError("access_changed", "The recipient connection changed", 409);
    const next = route.watch
      ? null
      : this.docs.notifications.enqueue(
          id,
          session,
          `${batch}:retry:${crypto.randomUUID()}`,
          batch,
        );
    this.w.run(
      "UPDATE doc_deliveries SET notification_id=? WHERE batch_id=? AND session_id=?",
      next && "notification_id" in next ? (next.notification_id ?? null) : null,
      batch,
      session,
    );
    return { batch_id: batch, session_id: session, state: "queued" };
  }
}
