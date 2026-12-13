import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  resolveSession,
  SessionIdentity,
  sessionIdFor,
  sessionOperatorId,
} from "../server/session-identity.ts";
import {
  migrateSessionIdentity,
  migrateSessionIds,
  migrateSessionLabels,
  migrateSessionProjects,
} from "../server/session-identity-migration.ts";
import { openDatabase } from "../server/storage.ts";

function previous() {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE projects(id TEXT PRIMARY KEY);
    CREATE TABLE roles(id TEXT PRIMARY KEY);
    CREATE TABLE entities(id TEXT PRIMARY KEY,kind TEXT,project_id TEXT);
    CREATE TABLE machines(id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,agent_type TEXT NOT NULL,source_namespace TEXT,native_session_id TEXT,label TEXT,role_id TEXT REFERENCES roles(id),revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,project_id TEXT REFERENCES projects(id),UNIQUE(source_namespace,native_session_id));
    CREATE INDEX original_session_label ON agent_sessions(label);
    CREATE TABLE session_aliases(alias TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES agent_sessions(id));
    CREATE TABLE session_runtimes(id TEXT PRIMARY KEY,session_id TEXT REFERENCES agent_sessions(id),native_session_id TEXT,termination TEXT,state TEXT);
    CREATE TABLE transcript_sources(id TEXT PRIMARY KEY,session_id TEXT REFERENCES agent_sessions(id),kind TEXT,source_key TEXT);
    CREATE TABLE session_events(id TEXT PRIMARY KEY,session_id TEXT REFERENCES agent_sessions(id),sequence INTEGER,source_id TEXT REFERENCES transcript_sources(id),source_sequence INTEGER,payload_hash TEXT);
    CREATE TRIGGER session_events_immutable BEFORE UPDATE ON session_events BEGIN SELECT RAISE(ABORT,'immutable'); END;
    CREATE TABLE transcript_deletions(sequence INTEGER PRIMARY KEY,session_id TEXT REFERENCES agent_sessions(id));
    CREATE TABLE tower_records(machine_id TEXT REFERENCES machines(id),tower_id TEXT,record TEXT,observed_at TEXT);
    CREATE TABLE retained_claims(id TEXT PRIMARY KEY,session_id TEXT REFERENCES agent_sessions(id));
    INSERT INTO agent_sessions(id,agent_type,source_namespace,native_session_id,label,created_at,updated_at) VALUES
      ('codex:native','codex','legacy','codex:native','codex:native','2026-01-01','2026-01-01'),
      ('imported','codex','native-import','native','Imported label','2026-01-02','2026-01-02');
    INSERT INTO entities SELECT id,'session',NULL FROM agent_sessions;
    INSERT INTO session_aliases VALUES('old-import-alias','imported');
    INSERT INTO transcript_sources VALUES('source-a','codex:native','native_import','export'),('source-b','imported','native_import','export');
    INSERT INTO session_events VALUES('event-a','codex:native',1,'source-a',1,'hash-a'),('event-b','imported',1,'source-b',1,'hash-b');
    INSERT INTO retained_claims VALUES('claim','imported');
    PRAGMA user_version=31;
  `);
  return db;
}
test("v31 sessions reconcile without rewriting retained event, alias-source or foreign-key evidence", () => {
  const db = previous();
  try {
    db.exec(`INSERT INTO machines VALUES('fixture-machine');
      INSERT INTO tower_records VALUES('fixture-machine','existing','{"harness":"codex","native_session_id":"native"}','2026-01-03'),
      ('fixture-machine','new','{"harness":"claude-code","native_session_id":"another-native"}','2026-01-03');`);
    const before = db.query("SELECT * FROM session_events ORDER BY id").all();
    migrateSessionIdentity(db);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 32 });
    migrateSessionProjects(db);
    expect(resolveSession(db, "imported")).toBe("codex:native");
    expect(resolveSession(db, "old-import-alias")).toBe("codex:native");
    const identity = new SessionIdentity(
      db,
      () => "2026-01-03",
      () => {},
    );
    expect(identity.physical("old-import-alias")).toBe("imported");
    expect(identity.describe("codex:native")?.observations?.[0]).toMatchObject({
      machine_id: "fixture-machine",
      tower_id: "existing",
    });
    expect(
      db.query("SELECT provider FROM session_identities WHERE native_id='another-native'").get(),
    ).toEqual({ provider: "claude" });
    expect(db.query("SELECT * FROM session_events ORDER BY id").all()).toEqual(before);
    expect(
      db.query("SELECT event_id,session_id,sequence FROM session_timeline ORDER BY sequence").all(),
    ).toEqual([
      { event_id: "event-a", session_id: "codex:native", sequence: 1 },
      { event_id: "event-b", session_id: "codex:native", sequence: 2 },
    ]);
    expect(db.query("SELECT session_id FROM retained_claims").get()).toEqual({
      session_id: "imported",
    });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => db.exec("UPDATE session_events SET payload_hash='changed'")).toThrow("immutable");
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name='original_session_label'").get(),
    ).toBeTruthy();
    const beforeAgain = db.query("SELECT * FROM session_timeline ORDER BY sequence").all();
    identity.register("imported", "codex", "native");
    expect(db.query("SELECT * FROM session_timeline ORDER BY sequence").all()).toEqual(beforeAgain);
    expect(identity.warnings("codex:native").some((w) => w.field === "transcript_source")).toBe(
      true,
    );
  } finally {
    db.close();
  }
});
test("failed reconciliation upgrade rolls back the original schema and data", () => {
  const db = previous();
  try {
    db.exec(
      "PRAGMA foreign_keys=OFF; UPDATE agent_sessions SET project_id='missing' WHERE id='imported'; PRAGMA foreign_keys=ON;",
    );
    expect(() => migrateSessionIdentity(db)).toThrow("retained references");
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 31 });
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name='session_identities'").get(),
    ).toBeNull();
    expect(db.query("SELECT COUNT(*) n FROM agent_sessions").get()).toEqual({ n: 2 });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  } finally {
    db.close();
  }
});

test("v53 keeps every known session project and forgets the unassigned marker", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`
      CREATE TABLE projects(id TEXT PRIMARY KEY);
      CREATE TABLE agent_sessions(id TEXT PRIMARY KEY,label TEXT,project_id TEXT REFERENCES projects(id));
      CREATE TABLE session_project_scopes(session_id TEXT NOT NULL REFERENCES agent_sessions(id),project_id TEXT REFERENCES projects(id));
      CREATE TRIGGER session_project_scope_insert AFTER INSERT ON agent_sessions BEGIN INSERT INTO session_project_scopes VALUES(NEW.id,NEW.project_id); END;
      CREATE TRIGGER session_project_scope_update AFTER UPDATE OF project_id ON agent_sessions BEGIN INSERT INTO session_project_scopes VALUES(NEW.id,NEW.project_id); END;
      INSERT INTO projects VALUES('a'),('b');
      INSERT INTO agent_sessions VALUES('both','Both','a'),('unassigned','None',NULL),('late','Late',NULL);
      INSERT INTO session_project_scopes VALUES('both','b');
      UPDATE agent_sessions SET project_id='b' WHERE id='late';
    `);
    migrateSessionProjects(db);
    expect(
      db.query("SELECT session_id,project_id FROM session_projects ORDER BY 1,2").all(),
    ).toEqual([
      { session_id: "both", project_id: "a" },
      { session_id: "both", project_id: "b" },
      { session_id: "late", project_id: "b" },
    ]);
    expect(db.query("SELECT * FROM agent_sessions ORDER BY id").all()).toEqual([
      { id: "both", label: "Both" },
      { id: "late", label: "Late" },
      { id: "unassigned", label: "None" },
    ]);
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name LIKE 'session_project_scope%'").all(),
    ).toEqual([]);
    migrateSessionProjects(db);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 53 });
  } finally {
    db.close();
  }
});

test("v54 renames every session to s_<hex> and keeps only externally supplied IDs resolvable", () => {
  const db = openDatabase(":memory:");
  try {
    const legacy = "session-0123456789abcdef",
      native = "claude:native-a",
      now = "2026-01-01";
    db.exec("PRAGMA user_version=53");
    for (const id of [legacy, native]) {
      db.query("INSERT INTO entities(id,kind,project_id) VALUES(?,'session',NULL)").run(id);
      db.query(
        "INSERT INTO agent_sessions(id,agent_type,native_session_id,created_at,updated_at) VALUES(?,'claude',?,?,?)",
      ).run(id, id, now, now);
      db.query("INSERT INTO operators VALUES(?,'agent','Agent','claude',?)").run(
        sessionOperatorId(id),
        now,
      );
    }
    db.query(
      "INSERT INTO session_identities(provider,native_id,session_id) VALUES('claude','native-a',?)",
    ).run(native);
    db.query(
      "INSERT INTO transcript_sources(id,session_id,kind,source_key,format_version,coverage,created_at) VALUES('source',?,'native_import','export','1','complete',?)",
    ).run(native, now);
    db.query(
      "INSERT INTO session_events(id,session_id,sequence,source_id,source_event_key,kind,payload_version,payload_hash,received_at) VALUES('event',?,1,'source','k','message',1,'hash',?)",
    ).run(native, now);
    db.query("INSERT INTO session_event_content VALUES('event',?,NULL)").run(
      JSON.stringify({ text: native }),
    );
    db.query(
      "INSERT INTO tasks(id,project_id,title,assignee,created_at,updated_at) VALUES('INBOX-1','prj-inbox','Work',?,?,?)",
    ).run(JSON.stringify({ kind: "session", id: native }), now, now);
    db.query(
      "INSERT INTO audit_operations VALUES('audit','c','api',?,'Agent','agent','claude',?,'explicit','tasks_update','k',?,'{}',NULL,NULL)",
    ).run(sessionOperatorId(native), native, now);

    migrateSessionIds(db);

    const renamed = sessionIdFor(native);
    expect(renamed).toMatch(/^s_[0-9a-f]{16}$/);
    expect(db.query("SELECT id,native_session_id FROM agent_sessions ORDER BY id").all()).toEqual(
      [
        { id: "s_0123456789abcdef", native_session_id: legacy },
        { id: renamed, native_session_id: native },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(resolveSession(db, legacy)).toBe(legacy);
    expect(resolveSession(db, native)).toBe(renamed);
    expect(db.query("SELECT session_id FROM session_events").get()).toEqual({
      session_id: renamed,
    });
    expect(db.query("SELECT payload FROM session_event_content").get()).toEqual({
      payload: JSON.stringify({ text: native }),
    });
    expect(db.query("SELECT native_id,session_id FROM session_identities").get()).toEqual({
      native_id: "native-a",
      session_id: renamed,
    });
    expect(
      JSON.parse((db.query("SELECT assignee FROM tasks").get() as { assignee: string }).assignee),
    ).toEqual({
      kind: "session",
      id: renamed,
    });
    expect(db.query("SELECT operator_id,session_id FROM audit_operations").get()).toEqual({
      operator_id: sessionOperatorId(renamed),
      session_id: renamed,
    });
    expect(
      db.query("SELECT 1 FROM operators WHERE id=?").get(sessionOperatorId(renamed)),
    ).toBeTruthy();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 54 });
    expect(() => db.exec("UPDATE session_events SET payload_hash='changed'")).toThrow(
      "append-only",
    );
  } finally {
    db.close();
  }
});

test("v65 repairs stale labels from matching Tower records and retires only label warnings", () => {
  const db = previous();
  try {
    migrateSessionIdentity(db);
    migrateSessionProjects(db);
    const identity = new SessionIdentity(
      db,
      () => "2026-01-03",
      () => {},
    );
    const session = "codex:native";
    identity.warn(session, "label", "Different names", ["Imported label", "New title"], [session]);
    db.exec("INSERT INTO machines VALUES('fixture-machine')");
    for (const [id, native, label, seen] of [
      ["a", "native", "New title", 300],
      ["b", "native", "Stale title", 100],
      ["c", "unrelated", "Other session", 500],
    ] as const) {
      db.query(
        "INSERT INTO session_tower_links VALUES('fixture-machine',?,'imported','processed')",
      ).run(id);
      db.query("INSERT INTO tower_records VALUES('fixture-machine',?,?,'2026-01-03')").run(
        id,
        JSON.stringify({
          harness: "codex",
          native_session_id: native,
          display_name: label,
          last_seen: seen,
        }),
      );
    }
    const before = identity.describe(session);
    if (!before) throw new Error("Missing fixture session");
    migrateSessionLabels(db);
    expect(identity.describe("old-import-alias")).toMatchObject({
      id: session,
      label: "New title",
      revision: before.revision + 1,
      identity_warnings: [{ field: "transcript_source" }],
    });
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 65 });
  } finally {
    db.close();
  }
});
