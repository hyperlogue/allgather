import {
  type AgentSession,
  AppError,
  can,
  type Operation,
  type Principal,
  type Role,
} from "../shared/contracts.ts";
import {
  inferredSessionIdentity,
  newSessionId,
  SessionIdentity,
  sessionIdFor,
  sessionIdPattern,
  sessionProvider,
} from "./session-identity.ts";
import { rejectWatcherSession } from "./watcher-recipients.ts";
import { digest, uid, type Workspace } from "./workspace.ts";

type Input = Record<string, unknown>;
export class Sessions {
  readonly identity: SessionIdentity;
  constructor(private w: Workspace) {
    this.identity = new SessionIdentity(
      w.db,
      () => w.now(),
      (id) => w.access.require(w.access.session(id)),
    );
  }
  resolve(id: string) {
    return this.identity.resolve(id);
  }
  canonicalId(id: string) {
    const resolved = this.resolve(id);
    return this.w.one("SELECT 1 FROM agent_sessions WHERE id=?", resolved)
      ? resolved
      : sessionIdFor(resolved);
  }
  get(id: string): AgentSession {
    const canonical = this.resolve(id);
    if (!this.w.one("SELECT 1 FROM agent_sessions WHERE id=?", canonical))
      throw new AppError("not_found", "Session not found", 404);
    this.w.access.require(this.w.access.session(canonical));
    return this.identity.describe(canonical)!;
  }
  role(id: string) {
    const r = this.w.one<Role>("SELECT * FROM roles WHERE id=?", id);
    if (!r) throw new AppError("not_found", "Role not found", 404);
    return r;
  }
  ensure(id: string, harness = "unknown", label?: string, projectId: string | null = null) {
    rejectWatcherSession(id);
    const original = id;
    id = this.resolve(id);
    const existing = this.w.one<AgentSession>("SELECT * FROM agent_sessions WHERE id=?", id);
    if (existing) this.w.access.require(this.w.access.session(id));
    else {
      if (!sessionIdPattern.test(id)) {
        if (this.w.one("SELECT 1 FROM entities WHERE id=?", id))
          throw new AppError("identity_conflict", "This ID belongs to another entity kind", 409);
        id = sessionIdFor(id);
      }
      this.w.graph.ensure(id, "session", null);
      this.w.run(
        "INSERT INTO agent_sessions(id,agent_type,label,created_at,updated_at) VALUES(?,?,?,?,?)",
        id,
        harness,
        label ?? null,
        this.w.now(),
        this.w.now(),
      );
    }
    const native = inferredSessionIdentity(original, harness);
    if (native) id = this.identity.register(id, native.provider, native.native_id);
    if (projectId !== null) this.w.access.require(this.w.access.project(projectId));
    this.identity.enrich(id, {
      harness,
      label,
      ...(projectId !== null ? { project_id: projectId } : {}),
    });
    if (original !== id && !this.w.one("SELECT 1 FROM agent_sessions WHERE id=?", original))
      this.w.run(
        "INSERT OR IGNORE INTO session_aliases(alias,session_id) VALUES(?,?)",
        original,
        id,
      );
    return this.get(id);
  }
  pushTarget(sessionId: string) {
    if (this.identity.runtimeNamespaces(sessionId).length > 1) return null;
    const session = this.get(sessionId),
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
  observe(machine: string, towerId: string, record: Record<string, unknown>) {
    const provider = sessionProvider(record.harness),
      native = record.native_session_id;
    if (!provider || typeof native !== "string" || !native || native.length > 160) return;
    const project = this.checkoutProject(machine, record.checkout_id);
    const fingerprint = digest(
      JSON.stringify([provider, native, record.display_name ?? null, project]),
    );
    const linked = this.w.one<{ session_id: string; fingerprint: string }>(
      "SELECT session_id,fingerprint FROM session_tower_links WHERE machine_id=? AND tower_id=?",
      machine,
      towerId,
    );
    if (linked?.fingerprint === fingerprint) return;
    this.w.recordSessionObservation(machine, () => {
      const known = this.w.one<{ session_id: string }>(
        "SELECT session_id FROM session_identities WHERE provider=? AND native_id=?",
        provider,
        native,
      );
      const id =
        linked?.session_id ??
        known?.session_id ??
        this.ensure(
          newSessionId(),
          String(record.harness),
          typeof record.display_name === "string" ? record.display_name : undefined,
          project,
        ).id;
      const canonical = this.identity.register(id, provider, native);
      const binding = this.w.one<{ provider: string; native_id: string }>(
        "SELECT provider,native_id FROM session_identities WHERE session_id=?",
        canonical,
      );
      if (binding?.provider === provider && binding.native_id === native)
        this.identity.enrich(id, {
          label: typeof record.display_name === "string" ? record.display_name : undefined,
          harness: String(record.harness),
          ...(project ? { project_id: project } : {}),
        });
      this.w.run(
        "INSERT INTO session_tower_links VALUES(?,?,?,?) ON CONFLICT(machine_id,tower_id) DO UPDATE SET fingerprint=excluded.fingerprint",
        machine,
        towerId,
        canonical,
        fingerprint,
      );
      return { session_id: canonical };
    });
  }
  native(machine: string, harness: string, native: string) {
    const provider = sessionProvider(harness);
    if (!provider) throw new AppError("unsupported_harness", "Unknown session harness");
    const known = this.w.one<{ session_id: string }>(
      "SELECT session_id FROM session_identities WHERE provider=? AND native_id=?",
      provider,
      native,
    );
    if (known) return known.session_id;
    let session = "";
    this.w.recordSessionObservation(machine, () => {
      session = this.identity.register(this.ensure(newSessionId(), harness).id, provider, native);
      return { session_id: session };
    });
    return session;
  }
  describe(
    session: string,
    machine: string,
    found: {
      label: string | null;
      cwd: string | null;
      first_at: string | null;
      last_at: string | null;
    },
  ) {
    const known = this.w.one<{
      label: string | null;
      projects: number;
      created_at: string;
      updated_at: string;
      tracked: number;
    }>(
      `SELECT label,created_at,updated_at,(SELECT COUNT(*) FROM session_projects p WHERE p.session_id=s.id) projects,
         (EXISTS(SELECT 1 FROM session_runtimes r WHERE r.session_id=s.id) OR EXISTS(SELECT 1 FROM session_tower_links l WHERE l.session_id=s.id)) tracked
       FROM agent_sessions s WHERE id=?`,
      session,
    );
    if (!known) return;
    const label = known.label ? null : found.label,
      project = known.projects || !found.cwd ? null : this.directoryProject(machine, found.cwd),
      created = found.first_at && found.first_at < known.created_at ? found.first_at : null,
      updated =
        found.last_at &&
        !known.tracked &&
        (label ||
          project ||
          Math.abs(Date.parse(known.updated_at) - Date.parse(found.last_at)) >= 60000)
          ? found.last_at
          : null;
    if (label || project || created || updated)
      this.w.recordSessionObservation(machine, () => {
        if (label || project)
          this.identity.enrich(session, {
            ...(label ? { label } : {}),
            ...(project ? { project_id: project } : {}),
          });
        this.w.run(
          "UPDATE agent_sessions SET created_at=COALESCE(?,created_at),updated_at=COALESCE(?,updated_at) WHERE id=?",
          created,
          updated,
          session,
        );
        return { session_id: session };
      });
  }
  private directoryProject(machine: string, directory: string) {
    const checkouts = this.w.all<{ project_id: string; path: string }>(
      `SELECT DISTINCT pr.project_id,json_extract(c.record,'$.path') path FROM tower_checkouts c
         JOIN project_repositories pr ON pr.repository_id=c.repository_id
       WHERE c.machine_id=?1 AND (json_extract(c.record,'$.path')=?2 OR substr(?2,1,length(json_extract(c.record,'$.path'))+1)=json_extract(c.record,'$.path')||'/')`,
      machine,
      directory,
    );
    const deepest = Math.max(...checkouts.map((checkout) => checkout.path.length)),
      projects = checkouts.filter((checkout) => checkout.path.length === deepest);
    return projects.length === 1 ? (projects[0]?.project_id ?? null) : null;
  }
  private checkoutProject(machine: string, checkout: unknown) {
    if (typeof checkout !== "string") return null;
    const projects = this.w.all<{ project_id: string }>(
      "SELECT DISTINCT pr.project_id FROM tower_checkouts c JOIN project_repositories pr ON pr.repository_id=c.repository_id WHERE c.machine_id=? AND c.checkout_id=?",
      machine,
      checkout,
    );
    return projects.length === 1 ? (projects[0]?.project_id ?? null) : null;
  }
  private bind(id: string, role: string) {
    const s = this.get(id);
    this.role(role);
    if (s.role_id === role) return s;
    if (s.role_id)
      throw new AppError(
        "role_conflict",
        "This session already has a role. Use a new session for a different role.",
        409,
      );
    this.w.run(
      "UPDATE agent_sessions SET role_id=?,revision=revision+1,updated_at=? WHERE id=?",
      role,
      this.w.now(),
      s.id,
    );
    return this.get(s.id);
  }
  read(name: Operation, a: Input, p: Principal) {
    if (name === "roles_list")
      return this.w.access.project(null)
        ? this.w.all<Role>("SELECT * FROM roles ORDER BY name,id")
        : [];
    if (name === "sessions_get") return this.get(String(a.target_session_id));
    if ((a.project_id || a.project_ids || a.task_id) && !can(p, "tasks:read"))
      throw new AppError("forbidden", "Work filters require tasks:read", 403);
    const projects = this.w.projectScope(a),
      task = a.task_id ? this.w.task(String(a.task_id)).id : null;
    if (a.machine_id) this.w.executions.machine(String(a.machine_id));
    if (a.since && a.until && String(a.since) > String(a.until))
      throw new AppError("invalid_range", "The start time must precede the end time");
    const where = ["s.merged_into IS NULL"],
      args: (string | number)[] = [];
    const filter = (sql: string, ...values: (string | number)[]) => {
      where.push(sql);
      args.push(...values);
    };
    if (a.query)
      filter(
        "(EXISTS(SELECT 1 FROM agent_sessions sm WHERE (sm.id=s.id OR sm.merged_into=s.id) AND instr(lower(sm.id||' '||COALESCE(sm.label,'')||' '||sm.agent_type||' '||COALESCE(sm.native_provider,'')||':'||COALESCE(sm.native_session_id,'')),?)>0) OR EXISTS(SELECT 1 FROM session_aliases sa WHERE sa.session_id=s.id AND instr(lower(sa.alias),?)>0))",
        String(a.query).toLowerCase(),
        String(a.query).toLowerCase(),
      );
    if (a.role_id)
      filter(
        "EXISTS(SELECT 1 FROM agent_sessions sm WHERE (sm.id=s.id OR sm.merged_into=s.id) AND sm.role_id=?)",
        String(a.role_id),
      );
    if (a.machine_id)
      filter(
        "s.id IN (SELECT sm.session_id FROM (SELECT session_id FROM session_runtimes WHERE machine_id=? UNION SELECT session_id FROM session_tower_links WHERE machine_id=? UNION SELECT session_id FROM transcript_files WHERE machine_id=?) r JOIN session_members sm ON sm.member_id=r.session_id)",
        String(a.machine_id),
        String(a.machine_id),
        String(a.machine_id),
      );
    if (a.since) filter("s.created_at>=?", String(a.since));
    if (a.until) filter("s.created_at<=?", String(a.until));
    if (projects)
      filter(
        `s.id IN (WITH scope(id) AS (SELECT value FROM json_each(?))
          SELECT sm.session_id FROM session_projects ps JOIN session_members sm ON sm.member_id=ps.session_id WHERE ps.project_id IN scope
          UNION SELECT sm.session_id FROM relations r JOIN entities e ON e.id=r.target_id JOIN session_members sm ON sm.member_id=r.source_id WHERE e.project_id IN scope
          UNION SELECT tm.session_id FROM relations r JOIN entities e ON e.id=r.source_id JOIN session_members tm ON tm.member_id=r.target_id WHERE e.project_id IN scope AND NOT EXISTS(SELECT 1 FROM session_members sm WHERE sm.member_id=r.source_id AND sm.session_id=tm.session_id)
          UNION SELECT sm.session_id FROM session_members sm WHERE EXISTS(SELECT 1 FROM audit_operations o JOIN audit_changes c ON c.operation_id=o.id WHERE o.session_id=sm.member_id AND c.project_id IN scope))`,
        JSON.stringify(projects),
      );
    if (task)
      filter(
        `s.id IN (SELECT sm.session_id FROM relations r JOIN session_members sm ON sm.member_id=r.source_id WHERE r.target_id=?
          UNION SELECT sm.session_id FROM relations r JOIN session_members sm ON sm.member_id=r.target_id WHERE r.source_id=?
          UNION SELECT sm.session_id FROM task_comments c JOIN session_members sm ON sm.member_id=c.session_id WHERE c.task_id=?
          UNION SELECT sm.session_id FROM audit_changes c JOIN audit_operations o ON o.id=c.operation_id JOIN session_members sm ON sm.member_id=o.session_id WHERE c.task_id=?)`,
        task,
        task,
        task,
        task,
      );
    const access = this.w.access.sessionSql("s");
    filter(access.sql, ...access.args);
    const sql = `FROM agent_sessions s WHERE ${where.join(" AND ")}`,
      cursor = Number(a.cursor ?? 0),
      limit = Number(a.limit ?? 50),
      rows = this.w.all<{ id: string; total: number }>(
        `SELECT s.id,COUNT(*) OVER () total ${sql} ORDER BY s.created_at DESC,s.id LIMIT ? OFFSET ?`,
        ...args,
        limit,
        cursor,
      ),
      total = rows[0]?.total ?? this.w.one<{ n: number }>(`SELECT COUNT(*) n ${sql}`, ...args)!.n;
    return {
      items: rows.map((row) => {
        const session = this.get(row.id);
        if (!a.include_runtime) return session;
        const runtime = this.w.executions.runtime(session.id);
        return {
          ...session,
          runtime: runtime && {
            state: runtime.state,
            connected: runtime.connected,
            fenced: runtime.fenced,
          },
        };
      }),
      total,
      next_cursor: cursor + limit < total ? cursor + limit : null,
    };
  }

  write(name: Operation, a: Input) {
    if (name === "roles_create") {
      const id = uid("role");
      if (this.w.one("SELECT 1 FROM roles WHERE name=?", String(a.name)))
        throw new AppError("name_conflict", "A role with this name exists", 409);
      this.w.run(
        "INSERT INTO roles(id,name,description,created_at) VALUES(?,?,?,?)",
        id,
        String(a.name),
        String(a.description),
        this.w.now(),
      );
      this.w.graph.ensure(id, "role");
      return this.role(id);
    }
    if (name === "roles_update" || name === "roles_delete") {
      const r = this.role(String(a.role_id));
      if (r.revision !== a.expected_revision)
        throw new AppError("revision_conflict", "Read the current role revision", 409);
      if (name === "roles_delete") {
        if (
          this.w.one(
            "SELECT 1 FROM agent_sessions WHERE role_id=? UNION ALL SELECT 1 FROM tasks WHERE json_extract(assignee,'$.kind')='role' AND json_extract(assignee,'$.id')=? UNION ALL SELECT 1 FROM audit_operations WHERE role_id=? UNION ALL SELECT 1 FROM task_comments WHERE role_id=? UNION ALL SELECT 1 FROM relations WHERE source_id=? OR target_id=? LIMIT 1",
            r.id,
            r.id,
            r.id,
            r.id,
            r.id,
            r.id,
          )
        )
          throw new AppError(
            "role_in_use",
            "Referenced roles must remain available for history",
            409,
          );
        this.w.graph.retire(r.id, r.name);
        this.w.run("DELETE FROM roles WHERE id=?", r.id);
        return { id: r.id, deleted: true };
      }
      if (a.name && this.w.one("SELECT 1 FROM roles WHERE name=? AND id!=?", String(a.name), r.id))
        throw new AppError("name_conflict", "A role with this name exists", 409);
      this.w.run(
        "UPDATE roles SET name=?,description=?,revision=revision+1 WHERE id=?",
        String(a.name ?? r.name),
        String(a.description ?? r.description),
        r.id,
      );
      return this.role(r.id);
    }
    const id = this.resolve(String(a.target_session_id));
    if (name === "sessions_bind_role") {
      const s = this.get(id);
      if (s.role_id === a.role_id) return s;
      if (s.revision !== a.expected_revision)
        throw new AppError("revision_conflict", "Read the current session revision", 409);
      return this.bind(id, String(a.role_id));
    }
    if (
      this.w.one(
        "SELECT 1 FROM session_runtimes WHERE session_id IN (SELECT member_id FROM session_members WHERE session_id=?)",
        id,
      )
    ) {
      const native = this.w.one<{ provider: string; native_id: string }>(
        "SELECT provider,native_id FROM session_identities WHERE session_id=?",
        id,
      );
      if (
        !native ||
        native.native_id !== a.native_session_id ||
        native.provider !== sessionProvider(a.harness)
      )
        throw new AppError(
          "session_managed",
          "Managed session declarations must match the recorded provider and native identity",
          409,
        );
    }
    if (
      (a.source_namespace || a.native_session_id) &&
      (!a.source_namespace || !a.native_session_id)
    )
      throw new AppError("invalid_identity", "Supply both source_namespace and native_session_id");
    const session = this.ensure(id, String(a.harness), undefined, this.w.access.initialProject(a));
    const canonical = a.native_session_id
      ? this.identity.register(session.id, String(a.harness), String(a.native_session_id))
      : session.id;
    this.identity.enrich(session.id, {
      harness: String(a.harness),
      label: a.label as string | undefined,
      role_id: a.role_id as string | undefined,
      source_namespace: a.source_namespace as string | undefined,
      ...(a.project_id ? { project_id: this.w.access.initialProject(a)! } : {}),
    });
    return this.get(canonical);
  }
}
