import type { Database } from "bun:sqlite";

const renames = [
  ["version_files", "doc_version_files"],
  ["audit_changes", "audit_events"],
] as const;

export function migrateTableNames(db: Database) {
  db.transaction(() => {
    for (const [from, to] of renames)
      if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(from))
        db.exec(`ALTER TABLE "${from}" RENAME TO "${to}"`);
    db.exec("PRAGMA user_version=62");
  }).immediate();
}
