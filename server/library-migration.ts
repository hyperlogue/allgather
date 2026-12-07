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
