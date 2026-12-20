import { AppError, can, type Operation, type Principal } from "../shared/contracts.ts";
import { uid, type Workspace } from "./workspace.ts";

type Input = Record<string, unknown>;
type Watch = {
  task_id: string;
  session_id: string;
  registration_id: string;
  principal: string;
  comments: number;
  status: number;
  last_status: string;
};
export class TaskWatches {
  constructor(private w: Workspace) {}
  private session(a: Input, p: Principal) {
    if (!can(p, "tasks:read"))
      throw new AppError("forbidden", "Task watchers require task read access", 403);
    this.w.task(String(a.task_id));
    const session = this.w.identify(p, a).session_id;
    if (!session)
      throw new AppError(
        "agent_required",
        "Register or fetch updates as your own agent session",
        403,
      );
    return session;
  }
  private status(id: string) {
    const task = this.w.task(id);
    return task.status === "closed" ? (task.is_done ? "completed" : "cancelled") : task.status;
  }
  write(name: Operation, a: Input, p: Principal) {
    const task = String(a.task_id),
      session = this.session(a, p);
    if (name === "tasks_ack_update") {
      const result = this.w.run(
        "UPDATE task_watch_updates SET acknowledged=1 WHERE id=? AND task_id=? AND session_id=? AND principal=?",
        String(a.update_id),
        task,
        session,
        p.id,
      );
      if (!result.changes) throw new AppError("not_found", "Task update not found", 404);
      return { acknowledged: true };
    }
    const existing = this.w.one<Watch>(
      "SELECT * FROM task_watchers WHERE task_id=? AND session_id=?",
      task,
      session,
    );
    if (existing && (JSON.parse(existing.principal) as Principal).id !== p.id)
      throw new AppError("forbidden", "This session's watch belongs to another connection", 403);
    if (name === "tasks_unwatch") {
      if (existing) {
        this.w.docs?.workers.state(existing.registration_id, "retired");
        this.w.run("DELETE FROM task_watchers WHERE task_id=? AND session_id=?", task, session);
      }
      return { subscribed: false };
    }
    if (!a.comments && !a.status)
      throw new AppError("invalid_filter", "Select comments, status changes, or both");
    this.register(
      task,
      session,
      p,
      Boolean(a.comments),
      Boolean(a.status),
      existing?.registration_id,
    );
    return {
      task_id: task,
      session_id: session,
      comments: a.comments,
      status: a.status,
      subscribed: true,
    };
  }
  watchReview(task: string) {
    const session = this.w.operator.session_id,
      p = this.w.principal;
    if (
      this.w.operator.kind !== "agent" ||
      !session ||
      !this.w.docs ||
      !can(p, "tasks:read") ||
      !can(p, "docs:notify") ||
      this.w.one("SELECT 1 FROM task_watchers WHERE task_id=? AND session_id=?", task, session)
    )
      return;
    this.register(task, session, p, true, true);
  }
  private register(
    task: string,
    session: string,
    p: Principal,
    comments: boolean,
    status: boolean,
    registration = uid("subscription"),
  ) {
    const docs = this.w.docs;
    if (!docs)
      throw new AppError("storage_unavailable", "Notification transport is unavailable", 503);
    docs.workers.save(`session:${session}`, p.id, {
      id: registration,
      docId: task,
      listenerId: session,
      ...(p.grant_id && { grantId: p.grant_id }),
      mode: "explicit",
      actor: { role: "agent", sessionId: session },
    });
    this.w.run(
      `INSERT INTO task_watchers VALUES(?,?,?,?,?,?,?) ON CONFLICT(task_id,session_id) DO UPDATE SET comments=excluded.comments,status=excluded.status,last_status=excluded.last_status,principal=excluded.principal`,
      task,
      session,
      registration,
      JSON.stringify(p),
      Number(comments),
      Number(status),
      this.status(task),
    );
  }
  updates(a: Input, p: Principal) {
    const session = this.session(a, p);
    return this.w.page(
      this.w
        .all<{ id: string; payload: string }>(
          "SELECT id,payload FROM task_watch_updates WHERE task_id=? AND session_id=? AND principal=? AND acknowledged=0 ORDER BY rowid",
          String(a.task_id),
          session,
          p.id,
        )
        .map((r) => ({ id: r.id, ...JSON.parse(r.payload) })),
      a,
    );
  }
  changed(operation: string) {
    const watches = this.w.all<Watch>(
      `WITH changed(id) AS (SELECT DISTINCT task_id FROM audit_events WHERE operation_id=? AND task_id IS NOT NULL)
    SELECT w.* FROM task_watchers w WHERE w.task_id IN (SELECT id FROM changed UNION SELECT task_id FROM task_blockers WHERE waiting_on_task_id IN (SELECT id FROM changed))`,
      operation,
    );
    const actor = this.w.one<{ session_id: string | null }>(
      "SELECT session_id FROM audit_operations WHERE id=?",
      operation,
    )?.session_id;
    for (const watch of watches) {
      const p = JSON.parse(watch.principal) as Principal;
      try {
        this.w.withWatchAuthority(p, () => {
          if (
            !can(this.w.principal, "tasks:read") ||
            !can(this.w.principal, "docs:notify") ||
            !this.w.access.task(watch.task_id) ||
            !this.w.access.session(watch.session_id)
          )
            return;
          const status = this.status(watch.task_id),
            changed = status !== watch.last_status;
          if (changed)
            this.w.run(
              "UPDATE task_watchers SET last_status=? WHERE registration_id=?",
              status,
              watch.registration_id,
            );
          if (watch.session_id === actor) return;
          const comments = watch.comments
            ? this.w.all<{ id: string; body: string }>(
                "SELECT c.id,c.body FROM task_comments c JOIN audit_events d ON d.entity_type='task_comments' AND d.entity_id=c.id AND d.change_kind='insert' WHERE d.operation_id=? AND c.task_id=? ORDER BY c.sequence",
                operation,
                watch.task_id,
              )
            : [];
          if (!comments.length && !(watch.status && changed)) return;
          const payload = {
              task_id: watch.task_id,
              ...(watch.status && changed ? { from: watch.last_status, status } : {}),
              comments,
            },
            id = uid("update");
          this.w.run(
            "INSERT INTO task_watch_updates(id,task_id,session_id,principal,operation_id,payload) VALUES(?,?,?,?,?,?)",
            id,
            watch.task_id,
            watch.session_id,
            p.id,
            operation,
            JSON.stringify(payload),
          );
          const docs = this.w.docs;
          const reg = docs?.workers.get(watch.registration_id);
          if (
            !docs ||
            !reg ||
            !docs.notifications.authorized(p.id, watch.task_id, watch.session_id, p.grant_id) ||
            !docs.notifications.target(watch.session_id)
          )
            return;
          const body = `[allgather] Task ${watch.task_id}${payload.status ? ` · ${payload.status}` : ""}${comments.length ? ` · ${comments.length} new comment(s)` : ""}\nRun: allgather task updates ${watch.task_id}`;
          const sent = this.w.db
            .transaction(() =>
              docs.notifications.push(
                reg.subscription,
                uid("notification"),
                "task_update",
                id,
                body,
                payload,
              ),
            )
            .immediate();
          this.w.run(
            "UPDATE task_watch_updates SET notification_id=? WHERE id=?",
            sent.notification_id,
            id,
          );
        });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
      }
    }
  }
}
