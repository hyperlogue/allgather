import type { Database } from "bun:sqlite";
import schema from "./artifact-schema-v57.json";

const renamed = (name: string) =>
  name.replaceAll("Artifact", "Doc").replaceAll("artifacts", "docs").replaceAll("artifact", "doc");

export function restoreArtifactNames(db: Database) {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name='artifacts'").get()) return;
  for (const [current, previous] of [
    ["doc_version_files", "version_files"],
    ["audit_events", "audit_changes"],
  ])
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(current))
      db.exec(`ALTER TABLE "${current}" RENAME TO "${previous}"`);
  db.exec(
    "PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; PRAGMA ignore_check_constraints=ON",
  );
  try {
    db.transaction(() => {
      for (const { name } of db
        .query<{ name: string }, []>("SELECT name FROM temp.sqlite_schema WHERE type='trigger'")
        .all())
        db.exec(`DROP TRIGGER temp."${name}"`);
      const triggers = db
        .query<{ name: string; sql: string }, []>(
          "SELECT name,sql FROM sqlite_schema WHERE type='trigger'",
        )
        .all();
      for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
      const created = (sql: string) => /^CREATE (VIRTUAL TABLE|TABLE) "?(\w+)"?/.exec(sql);
      const triggerName = (sql: string) => /^CREATE TRIGGER "?(\w+)"?/.exec(sql)?.[1];
      const tables = schema.filter((sql) => created(sql));
      const indexes = schema.filter((sql) => !created(sql) && !triggerName(sql));
      const previous = new Map(
        schema.flatMap((sql) => {
          const name = triggerName(sql);
          return name ? [[renamed(name), sql] as const] : [];
        }),
      );
      for (const sql of tables) {
        const [, type, name] = created(sql) as RegExpExecArray;
        const current = renamed(name);
        if (type === "VIRTUAL TABLE") {
          db.exec(`DROP TABLE IF EXISTS "${current}"; ${sql}`);
          continue;
        }
        const staging = `staging_${name}`;
        db.exec(sql.replace(new RegExp(`^CREATE TABLE "?${name}"?`), `CREATE TABLE "${staging}"`));
        const present = new Set(
          db
            .query<{ name: string }, []>(`PRAGMA table_info("${current}")`)
            .all()
            .map((c) => c.name),
        );
        const columns = db
          .query<{ name: string }, []>(`PRAGMA table_info("${staging}")`)
          .all()
          .map((c) => c.name)
          .filter((c) => present.has(renamed(c)));
        if (present.size)
          db.exec(
            `INSERT INTO "${staging}"(${columns.map((c) => `"${c}"`).join(",")}) SELECT ${columns.map((c) => `"${renamed(c)}"`).join(",")} FROM "${current}"`,
          );
        db.exec(`DROP TABLE IF EXISTS "${current}"; ALTER TABLE "${staging}" RENAME TO "${name}"`);
      }
      for (const sql of indexes) {
        const index = /^CREATE (UNIQUE )?INDEX "?(\w+)"?/.exec(sql);
        if (index) db.exec(`DROP INDEX IF EXISTS "${renamed(index[2])}"`);
        db.exec(sql);
      }
      for (const { name, sql } of triggers) db.exec(previous.get(name) ?? sql);
    }).immediate();
  } finally {
    db.exec(
      "PRAGMA ignore_check_constraints=OFF; PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON",
    );
  }
}
