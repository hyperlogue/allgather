import type { Database } from "bun:sqlite";

export function migrateLibraryTrash(db: Database) {
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
  try {
    db.transaction(() => {
      for (const [table, field] of [
        ["artifacts", "state"],
        ["artifact_activity", "metric"],
        ["artifact_events", "event"],
        ["artifact_notifications", "event"],
      ]) {
        const schema = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
          )
          .get(table);
        if (!schema?.sql.includes("'archived'")) continue;
        const dependents = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('trigger','index') AND sql IS NOT NULL ORDER BY type, name",
          )
          .all(table);
        const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
        const values = columns.map(({ name }) =>
          name === field ? `CASE ${field} WHEN 'archived' THEN 'trashed' ELSE ${field} END` : name,
        );
        const replacement = `new_${table}`;
        db.exec(
          schema.sql
            .replace(`CREATE TABLE ${table}`, `CREATE TABLE ${replacement}`)
            .replaceAll("archived", "trashed"),
        );
        db.exec(`INSERT INTO ${replacement} SELECT ${values.join(",")} FROM ${table};
          DROP TABLE ${table}; ALTER TABLE ${replacement} RENAME TO ${table};`);
        for (const { sql } of dependents) db.exec(sql.replaceAll("archived", "trashed"));
      }
      if (
        !db.query("SELECT 1 FROM pragma_table_info('artifacts') WHERE name='purge_after'").get()
      ) {
        db.exec(`ALTER TABLE artifacts ADD COLUMN purge_after TEXT;
          UPDATE artifacts SET purge_after=strftime('%Y-%m-%dT%H:%M:%fZ',trashed_at,'+30 days') WHERE state='trashed';
          CREATE INDEX artifact_trash_deadlines ON artifacts(purge_after) WHERE state='trashed';`);
      }
      if (db.query("PRAGMA foreign_key_check").get())
        throw new Error("Library foreign key check failed");
      db.exec("PRAGMA user_version=45");
    }).immediate();
  } finally {
    db.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
  }
}

export function migratePages(db: Database) {
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
  try {
    db.transaction(() => {
      for (const table of [
        "artifacts",
        "artifact_versions",
        "threads",
        "comments",
        "thread_anchors",
        "thread_placements",
      ]) {
        const schema = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
          )
          .get(table)!.sql;
        if (!schema.includes("('files', 'html', 'diff')")) continue;
        const dependent = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
          )
          .all(table);
        const expanded = schema
          .replace(/CREATE TABLE "?\w+"?/, `CREATE TABLE new_${table}`)
          .replaceAll("('files', 'html', 'diff')", "('files', 'html', 'diff', 'page')")
          .replace(
            "(kind = 'diff' AND entrypoint IS NULL",
            "(kind = 'page' AND entrypoint IS NULL AND file_count IS NULL AND patch_body IS NULL) OR (kind = 'diff' AND entrypoint IS NULL",
          );
        db.exec(expanded);
        db.exec(
          `INSERT INTO new_${table} SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE new_${table} RENAME TO ${table}`,
        );
        for (const { sql } of dependent) db.exec(sql);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS document_pages(document_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE, revision INTEGER NOT NULL,state BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS page_snapshots(document_id TEXT NOT NULL,seq INTEGER NOT NULL,revision INTEGER NOT NULL,state BLOB NOT NULL,PRIMARY KEY(document_id,seq),FOREIGN KEY(document_id,seq) REFERENCES artifact_versions(artifact_id,seq) ON DELETE CASCADE);
      PRAGMA user_version=47;`);
      if (db.query("PRAGMA foreign_key_check").get())
        throw new Error("Page foreign key check failed");
    }).immediate();
  } finally {
    db.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
  }
}

export function migrateTaskWatches(db: Database) {
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
  try {
    db.transaction(() => {
      for (const table of ["worker_registrations", "artifact_notifications"]) {
        const sql = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
          )
          .get(table)!.sql;
        if (!sql.includes("REFERENCES artifacts(id)")) continue;
        const others = db
          .query<{ sql: string }, [string]>(
            "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
          )
          .all(table);
        db.exec(
          sql
            .replace(/CREATE TABLE "?\w+"?/, `CREATE TABLE new_${table}`)
            .replace("REFERENCES artifacts(id)", "REFERENCES entities(id)")
            .replace("('submitted','trashed')", "('submitted','trashed','task_update')"),
        );
        db.exec(
          `INSERT INTO new_${table} SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE new_${table} RENAME TO ${table}`,
        );
        for (const row of others) db.exec(row.sql);
      }
      db.exec(`CREATE TABLE IF NOT EXISTS task_watchers(task_id TEXT NOT NULL REFERENCES tasks(id), session_id TEXT NOT NULL REFERENCES agent_sessions(id), registration_id TEXT NOT NULL REFERENCES worker_registrations(id), principal TEXT NOT NULL, comments INTEGER NOT NULL,status INTEGER NOT NULL,last_status TEXT NOT NULL,PRIMARY KEY(task_id,session_id));
    CREATE TABLE IF NOT EXISTS task_watch_updates(id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), session_id TEXT NOT NULL,principal TEXT NOT NULL,operation_id TEXT NOT NULL,payload TEXT NOT NULL,notification_id TEXT,acknowledged INTEGER NOT NULL DEFAULT 0,UNIQUE(task_id,session_id,operation_id));
    CREATE TRIGGER IF NOT EXISTS purge_document_notifications AFTER DELETE ON artifacts BEGIN DELETE FROM artifact_notifications WHERE artifact_id=OLD.id; DELETE FROM worker_registrations WHERE artifact_id=OLD.id; END;
    PRAGMA user_version=49;`);
      if (db.query("PRAGMA foreign_key_check").get())
        throw new Error("Notification foreign key check failed");
    }).immediate();
  } finally {
    db.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
  }
}
