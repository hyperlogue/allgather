import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { AgentSession, Page } from "../shared/contracts.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

type Scale = { sessions: number; operations: number; relations: number; comments: number };

function seed(db: Database, scale: Scale, start: number) {
  let state = start;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)] as T;
  const skewed = <T>(items: T[]) => items[Math.floor(random() ** 2 * items.length)] as T;
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
  const projects = Array.from({ length: 6 }, (_, i) => `project-${i}`);
  const machines = ["machine-0", "machine-1", "machine-2"];
  const entities: { id: string; project: string | null }[] = [];
  const tasks: string[] = [];
  const sessions: string[] = [];
  const insert = (sql: string, ...values: (string | number | null)[]) =>
    db.query(sql).run(...values);
  db.transaction(() => {
    for (const [i, id] of projects.entries())
      insert(
        "INSERT INTO projects(id,name,description,created_at,slug) VALUES(?,?,'',?,?)",
        id,
        `Project ${i}`,
        at(0),
        `S${String.fromCharCode(65 + i)}`,
      );
    for (const id of machines)
      insert("INSERT INTO machines(id,name,created_at) VALUES(?,?,?)", id, id, at(0));
    for (let i = 0; i < 300; i++) {
      const id = `task-${i}`,
        project = skewed(projects);
      tasks.push(id);
      entities.push({ id, project });
      insert(
        "INSERT INTO tasks(id,project_id,title,created_at,updated_at) VALUES(?,?,?,?,?)",
        id,
        project,
        id,
        at(i),
        at(i),
      );
      insert("INSERT INTO entities(id,kind,project_id) VALUES(?,'task',?)", id, project);
    }
    for (let i = 0; i < 40; i++) {
      const id = `doc-${i}`,
        project = random() < 0.8 ? pick(projects) : null;
      entities.push({ id, project });
      insert("INSERT INTO entities(id,kind,project_id) VALUES(?,'doc',?)", id, project);
    }
    for (let i = 0; i < scale.sessions; i++) {
      const id = `session-${i}`,
        merged = sessions.length > 10 && random() < 0.2 ? pick(sessions) : null,
        project = random() < 0.1 ? pick(projects) : null;
      sessions.push(id);
      entities.push({ id, project });
      insert(
        "INSERT INTO agent_sessions(id,agent_type,label,created_at,updated_at,merged_into) VALUES(?,'codex',?,?,?,?)",
        id,
        id,
        at(Math.floor(random() * scale.sessions)),
        at(i),
        merged,
      );
      insert("INSERT INTO entities(id,kind,project_id) VALUES(?,'session',?)", id, project);
      if (merged && random() < 0.5)
        insert(
          "INSERT INTO relations VALUES(?,'continues',?,?,'',?)",
          `relation-merged-${i}`,
          ...(random() < 0.5 ? [id, merged] : [merged, id]),
          at(i),
        );
      if (random() < 0.4)
        insert("INSERT OR IGNORE INTO session_projects VALUES(?,?)", id, skewed(projects));
      if (random() < 0.3)
        insert(
          "INSERT INTO session_tower_links VALUES(?,?,?,'')",
          pick(machines),
          `tower-${i}`,
          id,
        );
    }
    for (let i = 0; i < scale.relations; i++) {
      const session = pick(sessions),
        other = random() < 0.15 ? pick(sessions) : pick(entities).id,
        [source, target] = random() < 0.6 ? [session, other] : [other, session];
      if (source !== target)
        insert(
          "INSERT OR IGNORE INTO relations VALUES(?,?,?,?,'',?)",
          `relation-${i}`,
          pick(["works_on", "mentions"]),
          source,
          target,
          at(i),
        );
    }
    for (let i = 0; i < scale.comments; i++)
      insert(
        "INSERT INTO task_comments(id,task_id,body,operator_name,operator_kind,session_id,created_at) VALUES(?,?,'','agent','agent',?,?)",
        `comment-${i}`,
        pick(tasks),
        random() < 0.8 ? pick(sessions) : `unknown-${i}`,
        at(i),
      );
    for (let i = 0; i < scale.operations; i++) {
      const id = `operation-${i}`,
        r = random();
      insert(
        "INSERT INTO audit_operations(id,connection_id,inlet,operator_id,operator_name,operator_kind,session_id,source,operation,operation_key,at,details) VALUES(?,'c','mcp','operator','agent','agent',?,'test','tasks_update',?,?,'{}')",
        id,
        r < 0.7 ? skewed(sessions) : r < 0.8 ? `unknown-${i}` : null,
        id,
        at(i),
      );
      for (let c = 1 + Math.floor(random() * 4); c > 0; c--) {
        const entity = pick(entities);
        insert(
          "INSERT INTO audit_changes(operation_id,entity_type,entity_id,change_kind,project_id,task_id) VALUES(?,'task',?,'update',?,?)",
          id,
          entity.id,
          random() < 0.9 ? entity.project : null,
          entity.id.startsWith("task-") ? entity.id : null,
        );
      }
    }
  })();
  return { projects, machines, tasks };
}

function expected(db: Database) {
  const rows = <T>(sql: string) => db.query(sql).all() as T[];
  const sessions = rows<{ id: string; created_at: string; merged_into: string | null }>(
      "SELECT id,created_at,merged_into FROM agent_sessions",
    ),
    group = new Map(sessions.map((s) => [s.id, s.merged_into ?? s.id])),
    project = new Map(
      rows<{ id: string; project_id: string | null }>("SELECT id,project_id FROM entities").map(
        (e) => [e.id, e.project_id],
      ),
    ),
    relations = rows<{ source_id: string; target_id: string }>("SELECT * FROM relations"),
    changes = rows<{
      session_id: string | null;
      project_id: string | null;
      task_id: string | null;
    }>(
      "SELECT o.session_id,c.project_id,c.task_id FROM audit_changes c JOIN audit_operations o ON o.id=c.operation_id",
    ),
    comments = rows<{ session_id: string | null; task_id: string }>("SELECT * FROM task_comments"),
    links = rows<{ session_id: string; machine_id: string }>("SELECT * FROM session_tower_links"),
    assigned = rows<{ session_id: string; project_id: string }>("SELECT * FROM session_projects");
  const listed = (matches: Set<string | undefined>) =>
    sessions
      .filter((s) => !s.merged_into && matches.has(s.id))
      .sort((a, b) =>
        a.created_at === b.created_at
          ? a.id < b.id
            ? -1
            : 1
          : a.created_at < b.created_at
            ? 1
            : -1,
      )
      .map((s) => s.id);
  return {
    projects(scope: string[]) {
      const inScope = (id: string | null | undefined) => !!id && scope.includes(id),
        matches = new Set<string | undefined>();
      for (const row of assigned)
        if (inScope(row.project_id)) matches.add(group.get(row.session_id));
      for (const r of relations) {
        const source = group.get(r.source_id),
          target = group.get(r.target_id);
        if (source && inScope(project.get(r.target_id))) matches.add(source);
        if (target && target !== source && inScope(project.get(r.source_id))) matches.add(target);
      }
      for (const c of changes)
        if (c.session_id && inScope(c.project_id)) matches.add(group.get(c.session_id));
      return listed(matches);
    },
    task(task: string) {
      const matches = new Set<string | undefined>();
      for (const r of relations) {
        if (r.target_id === task) matches.add(group.get(r.source_id));
        if (r.source_id === task) matches.add(group.get(r.target_id));
      }
      for (const c of comments)
        if (c.task_id === task && c.session_id) matches.add(group.get(c.session_id));
      for (const c of changes)
        if (c.task_id === task && c.session_id) matches.add(group.get(c.session_id));
      return listed(matches);
    },
    machine(machine: string) {
      return listed(
        new Set(links.filter((l) => l.machine_id === machine).map((l) => group.get(l.session_id))),
      );
    },
  };
}

function searcher(db: Database) {
  const w = new Workspace(db, () => new Date("2026-06-01T00:00:00Z")),
    owner = fixtureOwner(w);
  return (input: Record<string, unknown>) =>
    w.execute("sessions_search", input, owner) as Page<AgentSession>;
}

test("scoped session search matches project, task and machine evidence across merged sessions", () => {
  for (const start of [7, 42, 1234]) {
    const db = openDatabase(":memory:");
    try {
      const fixture = seed(
          db,
          { sessions: 120, operations: 400, relations: 300, comments: 150 },
          start,
        ),
        oracle = expected(db),
        search = searcher(db),
        ids = (input: Record<string, unknown>) => {
          const found: string[] = [];
          for (let cursor: number | null = 0; cursor !== null; ) {
            const page = search({ ...input, limit: 25, cursor });
            found.push(...page.items.map((s) => s.id));
            expect(page.total).toBeGreaterThanOrEqual(found.length);
            cursor = page.next_cursor;
            if (cursor === null) expect(page.total).toBe(found.length);
          }
          return found;
        };
      for (const scope of [
        ...fixture.projects.map((p) => [p]),
        fixture.projects.slice(2, 4),
        fixture.projects,
      ])
        expect(ids({ project_ids: scope })).toEqual(oracle.projects(scope));
      for (const task of fixture.tasks.slice(0, 40))
        expect(ids({ task_id: task })).toEqual(oracle.task(task));
      for (const machine of fixture.machines)
        expect(ids({ machine_id: machine })).toEqual(oracle.machine(machine));
      const scope = [fixture.projects[1]],
        all = oracle.projects(scope),
        page = search({ project_ids: scope, limit: 5, cursor: 5 });
      expect(page.items.map((s) => s.id)).toEqual(all.slice(5, 10));
      expect(page.total).toBe(all.length);
      expect(search({ project_ids: scope, limit: 5, cursor: all.length + 5 })).toEqual({
        items: [],
        total: all.length,
        next_cursor: null,
      });
    } finally {
      db.close();
    }
  }
});

test("scoped session search stays fast on a large audit history", () => {
  const db = openDatabase(":memory:");
  try {
    const fixture = seed(
        db,
        { sessions: 1500, operations: 60000, relations: 4000, comments: 6000 },
        99,
      ),
      search = searcher(db);
    for (const input of [
      ...fixture.projects.map((p) => ({ project_id: p })),
      { project_ids: fixture.projects },
      { task_id: fixture.tasks[0] },
      { machine_id: fixture.machines[0] },
    ]) {
      const started = performance.now(),
        page = search({ ...input, limit: 5, include_runtime: true });
      expect(performance.now() - started).toBeLessThan(500);
      expect(page.total).toBeGreaterThan(0);
    }
  } finally {
    db.close();
  }
});
