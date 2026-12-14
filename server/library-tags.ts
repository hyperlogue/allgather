import type { Database } from "bun:sqlite";
import { DocError } from "../shared/doc-validation.ts";
import type { LibraryFilter } from "../shared/library.ts";

function tagName(input: string) {
  const segments = input
    .normalize("NFC")
    .split("/")
    .map((part) => part.trim());
  if (segments.some((part) => !part || part === "." || part === "..") || input.length > 256)
    throw new DocError(
      "Tag names need nonempty slash-separated segments of at most 256 characters in total",
    );
  return segments.join("/");
}

export class LibraryTags {
  constructor(private db: Database) {}
  forDocument(id: string) {
    return this.db
      .query<{ name: string }, [string]>(
        `SELECT t.name FROM library_tags t JOIN document_tags d ON d.tag_id=t.id WHERE d.document_id=? ORDER BY t.normalized_name`,
      )
      .all(id)
      .map((row) => row.name);
  }
  set(id: string, input: string, assigned: boolean) {
    const name = tagName(input),
      key = name.toLowerCase();
    if (assigned) {
      this.db
        .query(
          "INSERT INTO library_tags(name,normalized_name) VALUES(?,?) ON CONFLICT(normalized_name) DO NOTHING",
        )
        .run(name, key);
      this.db
        .query(
          "INSERT OR IGNORE INTO document_tags SELECT ?,id FROM library_tags WHERE normalized_name=?",
        )
        .run(id, key);
    } else {
      this.db
        .query(
          "DELETE FROM document_tags WHERE document_id=? AND tag_id=(SELECT id FROM library_tags WHERE normalized_name=?)",
        )
        .run(id, key);
    }
  }
  branches(
    branch: string,
    projects: string[] | null,
    canRead: (project: string | null) => boolean,
  ) {
    const prefix = branch ? tagName(branch).toLowerCase() + "/" : "";
    const depth = prefix.split("/").length;
    const branches = new Map<string, { name: string; documents: Set<string> }>();
    const rows = this.db
      .query<{ id: string; project_id: string | null; name: string }, [string | null, string]>(
        `SELECT a.id,a.project_id,t.name FROM docs a JOIN document_tags d ON d.document_id=a.id JOIN library_tags t ON t.id=d.tag_id
      WHERE a.state='active' AND ((?1 IS NULL AND (a.project_id IS NULL OR a.project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))) OR a.project_id IN (SELECT value FROM json_each(?1))) AND instr(t.normalized_name,?2)=1 ORDER BY t.normalized_name`,
      )
      .all(projects ? JSON.stringify(projects) : null, prefix);
    for (const row of rows) {
      if (!canRead(row.project_id)) continue;
      const name = row.name.split("/").slice(0, depth).join("/"),
        key = name.toLowerCase();
      const branch = branches.get(key) ?? { name, documents: new Set<string>() };
      branch.documents.add(row.id);
      branches.set(key, branch);
    }
    return [...branches.values()].map(({ name, documents }) => ({ name, count: documents.size }));
  }
}
export function tagClause(filter: LibraryFilter, args: string[]) {
  if (filter.untagged) return "NOT EXISTS (SELECT 1 FROM document_tags WHERE document_id=docs.id)";
  if (filter.tag === undefined && filter.tag_prefix === undefined) return null;
  const branch = filter.tag === undefined ? null : tagName(filter.tag).toLowerCase();
  const conditions = ["d.document_id=docs.id"];
  if (branch !== null) {
    conditions.push("(t.normalized_name=? OR instr(t.normalized_name,?)=1)");
    args.push(branch, branch + "/");
  }
  if (filter.tag_prefix !== undefined) {
    conditions.push("instr(t.normalized_name,?)=1");
    args.push(filter.tag_prefix.normalize("NFC").trim().toLowerCase());
  }
  return `EXISTS (SELECT 1 FROM document_tags d JOIN library_tags t ON t.id=d.tag_id WHERE ${conditions.join(" AND ")})`;
}
