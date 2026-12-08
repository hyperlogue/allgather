import type { ArtifactDelivery, ArtifactNotificationSource } from "../shared/artifact-delivery.ts";
import { artifactNudgeText } from "../shared/artifact-prompt.ts";
import type { WorkerSubscription } from "../shared/artifact-subscription.ts";
import type { ArtifactActor, ArtifactNudge, ArtifactWatcher } from "../shared/artifacts.ts";
import { AppError, can, type Principal, type SessionCommand } from "../shared/contracts.ts";
import { effectiveScopes } from "../shared/permissions.ts";
import { resourceGrantsSchema } from "../shared/resource-grants.ts";
import type { Artifacts } from "./artifacts.ts";
import { sessionProvider } from "./session-identity.ts";
import { digest, uid, type Workspace } from "./workspace.ts";

const pushProviders = new Set(["claude", "codex", "antigravity"]);
export class ArtifactNotifications {
  constructor(
    private w: Workspace,
    private artifacts: Artifacts,
  ) {}
  subscribe(
    id: string,
    actor: ArtifactActor,
    p: Principal,
    mode: "explicit" | "fallback",
    key: string,
  ) {
    if (actor.role !== "agent")
      throw new AppError("agent_required", "Notification subscriptions require an agent session");
    if (!can(p, "artifacts:notify") || !can(p, "artifacts:read"))
      throw new AppError(
        "forbidden",
        "Subscriptions need artifact read and session control access",
        403,
      );
    this.artifacts.store.requireActive(id);
    const subscription: WorkerSubscription = {
      id: `subscription-${digest(`${p.id}\0${id}\0${key}`).slice(0, 32)}`,
      artifactId: id,
      listenerId: actor.sessionId,
      ...(p.grant_id && { grantId: p.grant_id }),
      actor,
      mode,
    };
    this.artifacts.workers.retire(id, mode, actor, subscription.id);
    this.artifacts.workers.save(`session:${actor.sessionId}`, p.id, subscription);
    this.cancelRetired(id);
    return subscription;
  }
  unlisten(id: string, actor: ArtifactActor) {
    if (actor.role !== "agent")
      throw new AppError("agent_required", "Subscriptions belong to agent sessions");
    this.artifacts.workers.retire(id, null, actor);
    this.cancelRetired(id);
    return { unsubscribed: true };
  }
  private cancelRetired(id: string) {
    this.w.run(
      "UPDATE session_commands SET state='failed',result=?,updated_at=? WHERE state='queued' AND id IN (SELECT command_id FROM artifact_notifications WHERE artifact_id=? AND event='submitted' AND registration_id IN (SELECT id FROM worker_registrations WHERE state='retired'))",
      JSON.stringify({ code: "subscription_retired" }),
      this.w.now(),
      id,
    );
    this.w.run(
      "UPDATE artifact_notifications SET state='failed',error='Subscription retired',updated_at=? WHERE artifact_id=? AND state='queued' AND event='submitted' AND registration_id IN (SELECT id FROM worker_registrations WHERE state='retired')",
      this.w.now(),
      id,
    );
  }
  selected(id: string, session?: string) {
    if (!session && this.artifacts.watches?.current(id)) return null;
    const row = this.w.one<{ id: string }>(
      "SELECT id FROM worker_registrations WHERE artifact_id=? AND state!='retired' AND (? IS NULL OR json_extract(body,'$.listenerId')=?) ORDER BY json_extract(body,'$.mode')='explicit' DESC,rowid DESC LIMIT 1",
      id,
      session ?? null,
      session ?? null,
    );
    return row ? this.artifacts.workers.get(row.id) : null;
  }
  authorized(principal: string, artifactId: string, sessionId: string, grantId?: string) {
    const task = !!this.w.one("SELECT 1 FROM tasks WHERE id=?", artifactId);
    const scope = task ? "tasks:read" : "artifacts:read";
    const credentials = this.w.all<{ resources: string; scopes: string; granted_scopes: string }>(
      "SELECT g.resources,t.scopes,g.scopes granted_scopes FROM oauth_tokens t JOIN oauth_clients c ON c.id=t.client_id JOIN oauth_grants g ON g.id=t.grant_id AND g.client_id=t.client_id AND g.resource=t.resource WHERE c.id=? AND (? IS NULL OR g.id=?) AND c.revoked=0 AND t.revoked=0 AND g.revoked=0 AND (t.expires>? OR t.refresh_hash IS NOT NULL AND t.refresh_expires>?) AND (EXISTS(SELECT 1 FROM json_each(t.scopes) WHERE value='admin') OR (EXISTS(SELECT 1 FROM json_each(t.scopes) WHERE value=?) AND EXISTS(SELECT 1 FROM json_each(t.scopes) WHERE value='artifacts:notify')))",
      principal,
      grantId ?? null,
      grantId ?? null,
      this.w.now(),
      this.w.now(),
      scope,
    );
    return credentials.some((credential) => {
      const effective = effectiveScopes(
        JSON.parse(credential.scopes),
        JSON.parse(credential.granted_scopes),
      );
      if (
        !effective.includes("admin") &&
        (!effective.includes(scope) || !effective.includes("artifacts:notify"))
      )
        return false;
      const resources = resourceGrantsSchema.safeParse(JSON.parse(credential.resources));
      if (!resources.success) return false;
      return this.w.access.run(
        { id: principal, kind: "client", scopes: [], resources: resources.data },
        () => {
          if (
            !(task ? this.w.access.task(artifactId) : this.w.access.artifact(artifactId)) ||
            !this.w.access.session(sessionId)
          )
            return false;
          const target = this.target(sessionId);
          return !target || this.w.access.machine(target.machine_id);
        },
      );
    });
  }
  pushWarning(sessionId: string) {
    const provider = sessionProvider(this.w.sessions.get(sessionId).agent_type);
    return provider && pushProviders.has(provider) && !this.target(sessionId)
      ? "No connected Tower session can push review notifications to this agent. Start Tower on its host, or wait with allgather doc watch."
      : null;
  }
  target(sessionId: string) {
    if (this.w.sessions.identity.runtimeNamespaces(sessionId).length > 1) return null;
    const session = this.w.sessions.get(sessionId),
      runtime = this.w.executions.runtime(sessionId);
    if (
      runtime?.tower_session_id &&
      runtime.connected &&
      !runtime.fenced &&
      !runtime.stop_requested &&
      !["ended", "error"].includes(runtime.state) &&
      this.w.executions.machine(runtime.machine_id).connected
    )
      return {
        kind: "managed" as const,
        machine_id: runtime.machine_id,
        tower_id: runtime.tower_session_id,
        runtime_id: runtime.id,
        generation: runtime.generation,
      };
    // A managed binding cannot silently become a generic message destination.
    if (runtime) return null;
    const native =
      session.native_session_id ?? session.id.replace(/^(codex|claude|antigravity):/, "");
    const matches = this.w
      .all<{ machine_id: string; tower_id: string; record: string }>(
        "SELECT r.* FROM tower_records r JOIN machines m ON m.id=r.machine_id WHERE m.connected=1",
      )
      .filter((r) => {
        if (
          this.w.one(
            "SELECT 1 FROM session_runtimes WHERE machine_id=? AND tower_session_id=?",
            r.machine_id,
            r.tower_id,
          )
        )
          return false;
        const data = JSON.parse(r.record);
        return (
          data.native_session_id === native &&
          (!session.agent_type ||
            session.agent_type === "unknown" ||
            sessionProvider(data.harness) === sessionProvider(session.agent_type)) &&
          !["exited", "lost"].includes(data.status) &&
          data.caps?.message !== "none"
        );
      });
    return matches.length === 1
      ? {
          kind: "message" as const,
          machine_id: matches[0].machine_id,
          tower_id: matches[0].tower_id,
        }
      : null;
  }
  dispatchError(command: SessionCommand): string | null {
    if (
      !["task_notification", "artifact_notification"].includes(
        String((command.payload.source as { kind?: string } | undefined)?.kind),
      )
    )
      return null;
    const n = this.w.one<{ registration_id: string; session_id: string; event: string }>(
      "SELECT registration_id,session_id,event FROM artifact_notifications WHERE command_id=?",
      command.id,
    );
    if (!n) return "Notification no longer exists";
    const record = this.artifacts.workers.get(n.registration_id);
    if (
      !record ||
      !this.authorized(
        record.principal,
        record.subscription.artifactId,
        record.subscription.listenerId,
        record.subscription.grantId,
      )
    )
      return "Notification subscription access expired or was revoked";
    if (
      n.event !== "trashed" &&
      (record.state === "retired" ||
        this.selected(record.subscription.artifactId, record.subscription.listenerId)?.subscription
          .id !== n.registration_id)
    )
      return "Notification subscription was retired or replaced";
    const runtime = this.w.executions.runtime(n.session_id);
    if (
      !runtime ||
      runtime.id !== command.runtime_id ||
      runtime.fenced ||
      runtime.stop_requested ||
      ["ended", "error"].includes(runtime.state)
    )
      return "Notification execution ended or changed";
    return null;
  }
  failQueued(commandId: string, reason: string) {
    this.w.run(
      "UPDATE session_commands SET state='failed',result=?,updated_at=? WHERE id=? AND state='queued'",
      JSON.stringify({ code: "notification_cancelled", message: reason }),
      this.w.now(),
      commandId,
    );
  }
  cancelQueuedFeedback(id: string) {
    for (const row of this.w.all<{ command_id: string }>(
      "SELECT command_id FROM artifact_notifications WHERE artifact_id=? AND event='submitted' AND command_id IS NOT NULL",
      id,
    ))
      this.failQueued(row.command_id, "Document moved to Trash");
    this.w.run(
      "UPDATE artifact_notifications SET state='failed',error='Document moved to Trash' WHERE artifact_id=? AND event='submitted' AND state='queued'",
      id,
    );
  }
  cancelQueued(artifactId: string, reason: string) {
    for (const n of this.w.all<{ command_id: string }>(
      "SELECT command_id FROM artifact_notifications WHERE artifact_id=? AND command_id IS NOT NULL",
      artifactId,
    ))
      this.failQueued(n.command_id, reason);
  }
  rejectConsent(machineId: string) {
    for (const n of this.w.all<{ command_id: string }>(
      "SELECT n.command_id FROM artifact_notifications n JOIN session_commands c ON c.id=n.command_id WHERE n.machine_id=? AND c.state='queued'",
      machineId,
    ))
      this.failQueued(n.command_id, "Machine enrollment does not grant acp:control");
  }
  refresh() {
    let changed = false;
    for (const row of this.w.all<{
      id: string;
      command_id: string;
      state: string;
      receipt: string | null;
      error: string | null;
    }>(
      "SELECT n.id,n.command_id,n.state,n.receipt,n.error FROM artifact_notifications n JOIN session_commands c ON c.id=n.command_id WHERE c.state IN ('queued','sent','unknown') OR n.state IN ('queued','sending','unknown') OR n.receipt IS NOT c.result",
    )) {
      let command = this.w.executions.command(row.command_id);
      if (command.state === "queued") {
        const reason =
          this.dispatchError(command) ??
          (!this.w.executions.managed.authority(command.id)
            ? "Notification control authority expired or was revoked"
            : null);
        if (reason) {
          this.failQueued(command.id, reason);
          command = this.w.executions.command(command.id);
        }
      }
      const receipt = command.result as {
        state?: string;
        acceptance?: { level?: string };
        error?: { code?: string };
        code?: string;
        message?: string;
        cancelled?: boolean;
      } | null;
      const accepted =
        receipt?.state === "accepted" &&
        ["adapter", "harness"].includes(receipt.acceptance?.level ?? "");
      const state = accepted
        ? "sent"
        : command.state === "queued"
          ? "queued"
          : command.state === "sent"
            ? "sending"
            : command.state === "failed"
              ? "failed"
              : "unknown";
      const error =
        state === "failed"
          ? (receipt?.message ??
            receipt?.error?.code ??
            receipt?.code ??
            (receipt?.cancelled ? "Prompt cancelled before dispatch" : "Prompt was rejected"))
          : state === "unknown"
            ? "Managed prompt acceptance is unknown; it will not be resent"
            : null;
      const encoded = command.result === null ? null : JSON.stringify(command.result);
      if (row.state !== state || row.receipt !== encoded || row.error !== error) {
        this.w.run(
          "UPDATE artifact_notifications SET state=?,receipt=?,error=?,updated_at=? WHERE id=?",
          state,
          encoded,
          error,
          this.w.now(),
          row.id,
        );
        changed = true;
      }
    }
    return changed;
  }
  watchers(id: string): ArtifactWatcher[] {
    this.artifacts.store.get(id);
    const live = this.artifacts.watches
      .all(id)
      .filter((w) => !w.info.actor.sessionId || this.w.access.session(w.info.actor.sessionId))
      .map((w) => w.info);
    const registered = this.artifacts.workers
      .retained()
      .filter(
        (r) => r.subscription.artifactId === id && this.w.access.session(r.subscription.listenerId),
      );
    for (const record of registered) {
      if (live.some((w) => w.actor.sessionId === record.subscription.listenerId)) continue;
      const selected = this.selected(id, record.subscription.listenerId);
      if (selected) live.push(this.registrationWatcher(selected));
    }
    return live;
  }
  private registrationWatcher(
    selected: NonNullable<ReturnType<ArtifactNotifications["selected"]>>,
  ): ArtifactWatcher {
    const s = selected.subscription,
      sessionId = s.actor.sessionId;
    if (!sessionId) throw new AppError("invalid_recipient", "Subscription has no session");
    const allowed = this.authorized(
        selected.principal,
        selected.subscription.artifactId,
        selected.subscription.listenerId,
        selected.subscription.grantId,
      ),
      target = allowed ? this.target(sessionId) : null,
      last = this.w.one<{ state: string; error: string | null }>(
        "SELECT state,error FROM artifact_notifications WHERE registration_id=? ORDER BY rowid DESC LIMIT 1",
        s.id,
      ),
      failed = last && ["failed", "unknown"].includes(last.state);
    return {
      id: s.id,
      kind: "listen",
      actor: s.actor,
      mode: s.mode,
      listenerId: s.listenerId,
      connectedAt: this.w.now(),
      label: this.w.sessions.get(sessionId).label,
      connectionState: !allowed || failed ? "failed" : target ? "connected" : "disconnected",
      error: failed
        ? last.error
        : !allowed
          ? "Connection access expired or was revoked"
          : target
            ? null
            : "No unique active Tower session matches this declared session",
    };
  }
  latest(id: string, notificationId?: string): ArtifactDelivery | null {
    const row = this.w.one<{
      id: string;
      event: "submitted" | "trashed";
      state: string;
      receipt: string | null;
      error: string | null;
      updated_at: string;
      route: "message" | "managed";
      command_id: string | null;
    }>(
      "SELECT id,event,state,receipt,error,updated_at,route,command_id FROM artifact_notifications WHERE artifact_id=? AND (? IS NULL OR id=?) ORDER BY rowid DESC LIMIT 1",
      id,
      notificationId ?? null,
      notificationId ?? null,
    );
    if (!row) return null;
    if (row.route === "managed" && row.command_id) {
      const receipt = row.receipt ? JSON.parse(row.receipt) : null;
      const level = receipt?.acceptance?.level;
      const acknowledgement =
        receipt?.state === "accepted" && (level === "adapter" || level === "harness")
          ? level
          : null;
      const ended = this.w.one<{ payload: string | null }>(
        "SELECT c.payload FROM session_events e JOIN session_event_content c ON c.id=e.id WHERE e.command_id=? AND e.kind='turn_end' ORDER BY e.sequence DESC LIMIT 1",
        row.command_id,
      );
      const reason = ended?.payload ? JSON.parse(ended.payload).stop_reason : null;
      const turn_state = ended?.payload
        ? reason === "cancelled"
          ? "cancelled"
          : reason === "error"
            ? "failed"
            : "completed"
        : null;
      const dispatch_state = receipt?.dispatch?.state ?? null;
      let message =
        row.state === "queued"
          ? "Managed prompt queued. The runtime owner has not accepted it yet."
          : row.state === "sending"
            ? "Submitted for managed prompt admission. Acceptance is not yet confirmed."
            : row.state === "unknown"
              ? "Managed prompt acceptance is unknown. It will not be resent automatically."
              : row.state === "failed"
                ? `Managed notification failed: ${row.error ?? "prompt rejected"}.`
                : acknowledgement === "adapter"
                  ? "The runtime adapter accepted the notification prompt. Harness acceptance and model processing are unconfirmed."
                  : "The harness acknowledged the notification prompt. Model processing is unconfirmed.";
      if (dispatch_state) message += ` Dispatch: ${dispatch_state}.`;
      if (receipt?.error)
        message += ` The adapter reported ${receipt.error.code}; partial effects ${receipt.error.may_have_effect ? "are possible" : "were not reported"}.`;
      if (turn_state)
        message += ` The correlated turn ${turn_state === "completed" ? "ended" : turn_state}. This does not establish review or task completion.`;
      return {
        id: row.id,
        event: row.event,
        state: row.state,
        acknowledgement,
        route: "managed",
        command_id: row.command_id,
        dispatch_state,
        turn_state,
        message,
        updated_at: row.updated_at,
      };
    }
    const receipt = row.receipt ? JSON.parse(row.receipt) : null,
      level = receipt?.acknowledgement;
    const acknowledgement =
      level === "harness" || level === "transport" || level === "pty_submission" ? level : null;
    const message =
      row.state === "queued"
        ? "Notification queued; no delivery acknowledgment yet."
        : row.state === "sending"
          ? "Waiting for Tower’s delivery acknowledgment."
          : row.state === "unknown"
            ? "Delivery is uncertain. This notification will not be resent automatically."
            : row.state === "failed"
              ? `Notification failed: ${row.error ?? "delivery was rejected"}`
              : acknowledgement === "harness"
                ? "The harness acknowledged the notification. Model processing is unconfirmed."
                : acknowledgement === "transport"
                  ? "Transport write completed. The agent may hold or refuse the notification. Agent acceptance and model processing are unconfirmed."
                  : acknowledgement === "pty_submission"
                    ? "Submitted to the terminal. Harness acceptance and model processing are unconfirmed."
                    : "Delivery was reported without an acknowledgment level. Agent acceptance and model processing are unconfirmed.";
    return {
      id: row.id,
      event: row.event,
      state: row.state,
      acknowledgement,
      route: "message",
      command_id: null,
      dispatch_state: null,
      turn_state: null,
      message,
      updated_at: row.updated_at,
    };
  }
  trash(id: string, lifecycle: { id: string; comment: { id: string; body: string } | null }) {
    const deliveries = [];
    for (const session of new Set(
      this.artifacts.workers
        .retained()
        .filter((r) => r.subscription.artifactId === id)
        .map((r) => r.subscription.listenerId),
    )) {
      if (this.artifacts.watches.current(id, session)) {
        deliveries.push({ session, state: "sent" });
        continue;
      }
      const record = this.selected(id, session);
      if (!record || !this.authorized(record.principal, id, session, record.subscription.grantId))
        continue;
      const doc = this.artifacts.store.get(id);
      const nudge: ArtifactNudge = {
        id: uid("notification"),
        artifactId: id,
        title: doc.title,
        event: "trashed",
        lifecycleEventId: lifecycle.id,
        comment: lifecycle.comment,
        ...(doc.latestVersion && { versionSeq: doc.latestVersion.seq }),
      };
      this.w.run(
        "INSERT INTO doc_trash_notices(doc_id,event_id,session_id,registration_id,envelope,state) VALUES(?,?,?,?,?,'queued')",
        id,
        lifecycle.id,
        session,
        record.subscription.id,
        JSON.stringify(nudge),
      );
      const result = this.sendTrashNotice(id, lifecycle.id, session);
      deliveries.push({ session, ...result });
    }
    return {
      state: deliveries.some((d) => d.state === "queued")
        ? "queued"
        : deliveries.some((d) => d.state === "failed")
          ? "failed"
          : deliveries.length
            ? "sent"
            : "none",
      deliveries,
    };
  }
  trashNotices(id: string) {
    return this.w
      .all<{ batch_id: string; session_id: string; state: string; error: string | null }>(
        "SELECT t.event_id batch_id,t.session_id,COALESCE(n.state,t.state) state,COALESCE(n.error,t.error) error FROM doc_trash_notices t LEFT JOIN artifact_notifications n ON n.id=t.notification_id WHERE t.doc_id=? ORDER BY t.rowid DESC",
        id,
      )
      .filter((row) => this.w.access.session(row.session_id))
      .map((row) => ({
        ...row,
        event: "trashed",
        state:
          row.state === "unknown" ? "unconfirmed" : row.state === "sent" ? "dispatched" : row.state,
      }));
  }
  sendTrashNotice(id: string, event: string, session: string, retry = false) {
    const row = this.w.one<{ registration_id: string; envelope: string; state: string }>(
      "SELECT t.registration_id,t.envelope,COALESCE(n.state,t.state) state FROM doc_trash_notices t LEFT JOIN artifact_notifications n ON n.id=t.notification_id WHERE t.doc_id=? AND t.event_id=? AND t.session_id=?",
      id,
      event,
      session,
    );
    if (!row || (retry && row.state !== "failed"))
      throw new AppError(
        "retry_unavailable",
        "Only definitively failed Trash notices can be retried",
        409,
      );
    const rec = this.artifacts.workers.get(row.registration_id);
    if (!rec || !this.authorized(rec.principal, id, session, rec.subscription.grantId))
      throw new AppError(
        "notification_access",
        "The original subscription no longer has access",
        403,
      );
    const nudge: ArtifactNudge = JSON.parse(row.envelope);
    nudge.id = retry ? uid("notification") : nudge.id;
    try {
      const sent = this.w.db
        .transaction(() =>
          this.push(
            rec.subscription,
            nudge.id,
            "trashed",
            retry ? `${event}:${nudge.id}` : event,
            artifactNudgeText(nudge),
            nudge,
            event,
            nudge.comment?.id ?? null,
          ),
        )
        .immediate();
      this.w.run(
        "UPDATE doc_trash_notices SET state='queued',error=NULL,notification_id=? WHERE event_id=? AND session_id=?",
        sent.notification_id,
        event,
        session,
      );
      return sent;
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      this.w.run(
        "UPDATE doc_trash_notices SET state='failed',error=?,notification_id=NULL WHERE event_id=? AND session_id=?",
        e.message,
        event,
        session,
      );
      return { state: "failed", error: e.message };
    }
  }
  enqueue(id: string, session: string, fingerprint: string, batch = fingerprint) {
    const artifact = this.artifacts.store.requireActive(id);
    const selected = this.selected(id, session);
    if (
      !selected ||
      !this.authorized(selected.principal, id, session, selected.subscription.grantId)
    )
      throw new AppError(
        "notification_access",
        "The selected connection has expired or was revoked",
        409,
      );
    const subscription = selected.subscription;
    const event = "submitted";
    const old = this.w.one<{
      state: string;
      error: string | null;
      route: string;
      command_id: string | null;
    }>(
      "SELECT state,error,route,command_id FROM artifact_notifications WHERE artifact_id=? AND registration_id=? AND fingerprint=? AND event=?",
      id,
      subscription.id,
      fingerprint,
      event,
    );
    if (old) {
      if (["unknown", "failed"].includes(old.state))
        throw new AppError(
          "notification_failed",
          old.error ??
            "Previous notification acceptance is unknown; inspect its delivery before sending again",
          409,
        );
      return {
        state: old.state === "sent" ? ("sent" as const) : ("queued" as const),
        repeated: true,
        route: old.route,
        command_id: old.command_id,
      };
    }
    const notification = uid("notification"),
      nudge: ArtifactNudge = {
        id: notification,
        artifactId: id,
        title: artifact.title,
        event,
        lifecycleEventId: null,
        comment: null,
      };
    return this.push(
      subscription,
      notification,
      event,
      fingerprint,
      artifactNudgeText(nudge) + ` --batch ${batch}`,
      nudge,
    );
  }
  push(
    subscription: WorkerSubscription,
    notification: string,
    event: "submitted" | "trashed" | "task_update",
    fingerprint: string,
    body: string,
    envelope: object,
    lifecycleId: string | null = null,
    commentId: string | null = null,
  ) {
    const id = subscription.artifactId;
    const runtime = this.w.executions.runtime(subscription.listenerId);
    this.w.run(
      "INSERT INTO artifact_notifications(id,artifact_id,registration_id,session_id,fingerprint,event,body,state,created_at,updated_at,envelope,route) VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)",
      notification,
      id,
      subscription.id,
      subscription.actor.sessionId,
      fingerprint,
      event,
      body,
      this.w.now(),
      this.w.now(),
      JSON.stringify(envelope),
      runtime ? "managed" : "message",
    );
    let commandId: string | null = null;
    if (runtime) {
      const source: ArtifactNotificationSource = {
        kind: event === "task_update" ? "task_notification" : "artifact_notification",
        notification_id: notification,
        artifact_id: id,
        registration_id: subscription.id,
        event,
        fingerprint,
        lifecycle_event_id: lifecycleId,
        comment_id: commentId,
      };
      const command = this.w.executions.queueNotification(runtime, body, source);
      commandId = command.id;
      this.w.run(
        "UPDATE artifact_notifications SET command_id=?,machine_id=?,tower_id=? WHERE id=?",
        command.id,
        runtime.machine_id,
        runtime.tower_session_id,
        notification,
      );
    }
    return {
      state: "queued" as const,
      notification_id: notification,
      command_id: commandId,
      route: runtime ? "managed" : "message",
    };
  }
}
