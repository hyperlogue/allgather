import type { Database } from "bun:sqlite";

const renames = [
  ["ARTIFACTS", "DOCS"],
  ["ARTIFACT", "DOC"],
  ["Artifacts", "Docs"],
  ["Artifact", "Doc"],
  ["artifacts", "docs"],
  ["artifact", "doc"],
] as const;
const rename = (text: string) => renames.reduce((s, [from, to]) => s.replaceAll(from, to), text);
const mentions = (text: string | null) => !!text && /artifact/i.test(text);

const untouchedTables =
  /^(session_|transcript|terminal|acp_|commit|scans$|sources$|blobs$|page_search_text$|document_pages|oauth_|passkeys$|sessions$|login_tokens$|cli_|mcp_|tower_|machine|checkout|repositor|project|tasks$|task_|dependencies$|library_tags$|private_request)/;
const freeTextColumn =
  /(^|_)(title|body|message|label|name|description|text|content|summary|prompt|path|key|hash|url|error|reason|note|receipt|meta_json|legacy_json|bytes|snapshot)$/;
const enumKeys = new Set([
  "kind",
  "type",
  "category",
  "metric",
  "entity_type",
  "entityType",
  "target_kind",
  "targetKind",
  "operation",
  "code",
  "event",
]);
const identifierValue = /^[A-Za-z_:.]+$/;

function renameJson(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => renameJson(item, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [mentions(k) ? rename(k) : k, renameJson(v, k)]),
    );
  if (typeof value === "string" && key && enumKeys.has(key) && identifierValue.test(value))
    return rename(value);
  return value;
}

function renamedValue(value: string): string {
  if (identifierValue.test(value)) return rename(value);
  if (!/^[[{]/.test(value)) return value;
  try {
    return JSON.stringify(renameJson(JSON.parse(value)));
  } catch {
    return value;
  }
}

type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };

export function migrateDocNames(db: Database) {
  db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
  try {
    db.transaction(() => {
      const schema = db
        .query<SchemaRow, []>(
          "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'",
        )
        .all();
      const virtual = schema.filter(
        (row) => row.type === "table" && row.sql?.startsWith("CREATE VIRTUAL TABLE"),
      );
      const shadow = (name: string) => virtual.some((v) => name.startsWith(`${v.name}_`));
      const renamedVirtual = virtual.filter((row) => mentions(row.sql));
      const rebuilt = schema.filter(
        (row) =>
          row.type === "table" &&
          !row.sql?.startsWith("CREATE VIRTUAL TABLE") &&
          !shadow(row.name) &&
          mentions(row.sql),
      );
      const rebuiltNames = new Set(rebuilt.map((row) => row.name));
      const triggers = schema.filter((row) => row.type === "trigger");
      const indexes = schema.filter(
        (row) => row.type === "index" && (rebuiltNames.has(row.tbl_name) || mentions(row.sql)),
      );

      db.exec("PRAGMA ignore_check_constraints=ON");
      for (const row of triggers) db.exec(`DROP TRIGGER "${row.name}"`);
      for (const row of indexes)
        if (!rebuiltNames.has(row.tbl_name)) db.exec(`DROP INDEX "${row.name}"`);
      for (const row of renamedVirtual) db.exec(`DROP TABLE "${row.name}"`);

      for (const row of rebuilt) {
        const target = rename(row.name),
          staging = `staging_${target}`;
        const columns = db
          .query<{ name: string }, []>(`PRAGMA table_info("${row.name}")`)
          .all()
          .map((column) => column.name);
        const created = rename(row.sql as string).replace(
          new RegExp(`^CREATE TABLE "?${target}"?`),
          `CREATE TABLE "${staging}"`,
        );
        if (created === rename(row.sql as string))
          throw new Error(`Cannot rebuild table ${row.name}`);
        db.exec(created);
        db.exec(
          `INSERT INTO "${staging}"(${columns.map((c) => `"${rename(c)}"`).join(",")}) SELECT ${columns.map((c) => `"${c}"`).join(",")} FROM "${row.name}"`,
        );
        db.exec(`DROP TABLE "${row.name}"`);
        db.exec(`ALTER TABLE "${staging}" RENAME TO "${target}"`);
      }

      const tables = db
        .query<{ name: string; sql: string }, []>(
          "SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .filter(
          (table) =>
            !table.sql.startsWith("CREATE VIRTUAL TABLE") &&
            !virtual.some((v) => table.name.startsWith(`${v.name}_`)) &&
            !untouchedTables.test(table.name),
        );
      for (const table of tables) {
        const withoutRowid = /WITHOUT\s+ROWID/i.test(table.sql);
        const columns = db
          .query<{ name: string; type: string }, []>(`PRAGMA table_info("${table.name}")`)
          .all()
          .filter((c) => !freeTextColumn.test(c.name) && /TEXT|^$/i.test(c.type));
        for (const { name } of columns) {
          const update = db.query(
            withoutRowid
              ? `UPDATE "${table.name}" SET "${name}"=?1 WHERE "${name}"=?2`
              : `UPDATE "${table.name}" SET "${name}"=?1 WHERE rowid=?2`,
          );
          const rows = db
            .query<{ id: number | string; value: string }, []>(
              `SELECT ${withoutRowid ? `DISTINCT "${name}"` : "rowid"} AS id,"${name}" AS value FROM "${table.name}" WHERE typeof("${name}")='text' AND "${name}" LIKE '%artifact%'`,
            )
            .all();
          for (const { id, value } of rows) {
            const next = renamedValue(value);
            if (next !== value) update.run(next, id);
          }
        }
      }
      db.exec("PRAGMA ignore_check_constraints=OFF");

      for (const row of renamedVirtual) {
        const name = rename(row.name);
        db.exec(rename(row.sql as string));
        db.exec(`INSERT INTO "${name}"("${name}") VALUES('rebuild')`);
      }
      for (const row of indexes) db.exec(rename(row.sql as string));
      for (const row of triggers) db.exec(rename(row.sql as string));

      if (db.query("PRAGMA foreign_key_check").get())
        throw new Error("Doc rename foreign key check failed");
      const problems = db
        .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check);
      if (problems.join() !== "ok")
        throw new Error(`Doc rename integrity check failed: ${problems.join("; ")}`);
      db.exec("PRAGMA user_version=58");
    }).immediate();
  } finally {
    db.exec(
      "PRAGMA ignore_check_constraints=OFF; PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON",
    );
  }
}
