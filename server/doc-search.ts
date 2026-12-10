import type { Database } from "bun:sqlite";
import MarkdownIt from "markdown-it";
import {
  type DocSearchMatch,
  type DocSearchOptions,
  type DocSearchResponse,
  docSearchTerms,
  SEARCH_FILE_BYTES,
  SEARCH_QUERY_LENGTH,
  searchMatchTarget,
  searchSnippet,
} from "../shared/doc-search.ts";
import { DocError } from "../shared/doc-validation.ts";
import type { Doc, DocDocumentTarget, DocVersion } from "../shared/docs.ts";
import { parseUnifiedDiff } from "../shared/patch-parser.ts";
import type { DocConversations } from "./doc-conversations.ts";
import type { DocStore } from "./doc-store.ts";

type Location = Omit<DocSearchMatch, "id" | "docId" | "category" | "snippet">;
type Document = {
  key: string;
  docId: string;
  category: DocSearchMatch["category"];
  name: string;
  body: string;
  location: Location;
};
const decodeEntity = new MarkdownIt().utils.unescapeAll;
async function htmlText(source: string): Promise<string> {
  const passive = await new HTMLRewriter()
    .on("head,script,style,template,noscript,svg,canvas,[hidden],[aria-hidden=true]", {
      element(element) {
        element.remove();
      },
    })
    .on("p,div,section,article,li,h1,h2,h3,h4,h5,h6,br,tr,header,footer,main", {
      element(element) {
        element.before("\n");
        element.after("\n");
      },
    })
    .transform(new Response(source))
    .text();
  let text = "";
  await new HTMLRewriter()
    .onDocument({
      text(chunk) {
        text += chunk.text;
      },
    })
    .transform(new Response(passive))
    .text();
  return text
    .replace(/&(?:#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, decodeEntity)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}
export function parseDocSearch(params: URLSearchParams): DocSearchOptions {
  const q = params.get("q")?.trim() ?? "";
  if (
    !q ||
    q.length > SEARCH_QUERY_LENGTH ||
    !docSearchTerms(q).length ||
    docSearchTerms(q).length > 16
  )
    throw new DocError(
      `Search requires words or numbers, up to 16 words and ${SEARCH_QUERY_LENGTH} characters`,
    );
  const choice = <T extends string>(
    name: string,
    choices: readonly T[],
    fallback?: T,
  ): T | undefined => {
    const value = params.get(name);
    if (value === null) return fallback;
    if (!choices.includes(value as T)) throw new DocError(`Invalid search ${name}`);
    return value as T;
  };
  const number = (name: string, fallback: number, min: number, max: number) => {
    const raw = params.get(name);
    if (raw === null) return fallback;
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(Number(raw)) ||
      Number(raw) < min ||
      Number(raw) > max
    )
      throw new DocError(`Search ${name} must be between ${min} and ${max}`);
    return Number(raw);
  };
  const project = params.get("project") ?? undefined;
  if (project !== undefined && (!project || project.length > 200))
    throw new DocError("Invalid search project");
  return {
    q,
    project,
    state: choice("state", ["active", "trashed"]),
    kind: choice("kind", ["files", "html", "diff", "page"]),
    tag: params.get("tag") ?? undefined,
    tag_prefix: params.get("tag_prefix") ?? undefined,
    untagged: choice("untagged", ["true", "false"]) === "true",
    history: choice("history", ["latest", "all"], "latest"),
    type: choice("type", ["all", "content", "conversation"], "all"),
    attention: choice("attention", ["true", "false"], "false") === "true",
    limit: number("limit", 50, 1, 100),
    offset: number("offset", 0, 0, 100000),
  };
}
function location(versionSeq: number | null, target: DocDocumentTarget | null = null): Location {
  return {
    versionSeq,
    path: target?.path ?? null,
    threadId: null,
    commentId: null,
    context:
      versionSeq === null
        ? { versionSeq: null, representation: null }
        : { versionSeq, representation: target?.kind ?? null },
    target,
  };
}
// The daemon's injected connection is the only writer. Immutable publications
// are indexed once, lazily (including old stores); mutable messages are reconciled
// after asynchronous reads, immediately before the synchronous search snapshot.
export class DocSearch {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly db: Database,
    private readonly store: DocStore,
    private readonly conversations: DocConversations,
  ) {}
  search(options: DocSearchOptions): Promise<DocSearchResponse> {
    const task = this.pending.then(() => this.run(options));
    this.pending = task.catch(() => {});
    return task;
  }
  private put(doc: Document): void {
    this.db
      .query(`INSERT INTO doc_search_documents
      (key, doc_id, version_seq, thread_id, comment_id, category, name, body, location_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
        name = excluded.name, body = excluded.body, location_json = excluded.location_json
      WHERE name <> excluded.name OR body <> excluded.body OR location_json <> excluded.location_json`)
      .run(
        doc.key,
        doc.docId,
        doc.location.versionSeq,
        doc.location.threadId,
        doc.location.commentId,
        doc.category,
        doc.name,
        doc.body,
        JSON.stringify(doc.location),
      );
  }
  private async index(version: DocVersion): Promise<void> {
    const id = version.docId,
      seq = version.seq;
    if (
      this.db
        .query("SELECT 1 FROM doc_search_versions WHERE doc_id = ? AND version_seq = ?")
        .get(id, seq)
    )
      return;
    const docs: Document[] = [];
    let skipped = 0;
    const add = (
      suffix: string,
      name: string,
      body: string,
      target: DocDocumentTarget | null,
      category: Document["category"] = "content",
    ) => {
      docs.push({
        key: JSON.stringify([id, seq, suffix]),
        docId: id,
        name,
        body,
        category,
        location: location(seq, target),
      });
    };
    if (version.summary || version.label)
      add("summary", version.label ?? "", version.summary ?? version.label!, null, "summary");
    if (version.kind === "page")
      add("blocks", "Page snapshot", this.store.pages.text(id, seq), null);
    else if (version.kind === "diff") {
      let group = 0;
      for (const file of parseUnifiedDiff(this.store.patch(id, seq))) {
        if (file.binary) {
          skipped++;
          continue;
        }
        for (const side of ["old", "new"] as const) {
          let lines: string[] = [],
            start = 0,
            previous = 0;
          const flush = () => {
            if (!lines.length) return;
            add(`patch-${group++}`, file.path, lines.join("\n"), {
              kind: "diff",
              versionSeq: seq,
              path: file.path,
              locator: { side, start, end: previous, quote: "" },
            });
            lines = [];
          };
          for (const row of file.lines) {
            const line = side === "old" ? (row.type === "del" ? row.oldLine : null) : row.newLine;
            if (row.type === "hunk" || line === null) {
              flush();
              continue;
            }
            if (lines.length && line !== previous + 1) flush();
            if (!lines.length) start = line;
            lines.push(row.text);
            previous = line;
          }
          flush();
        }
      }
    } else {
      for (const file of this.store.files(id, seq)) {
        if (version.kind === "html" && file.path !== version.entrypoint) continue;
        if (file.byteLength > SEARCH_FILE_BYTES) {
          skipped++;
          continue;
        }
        const bytes = await this.store.readFile(id, seq, file.path);
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          skipped++;
          continue;
        }
        if (text.includes("\0")) {
          skipped++;
          continue;
        }
        text = text.replaceAll("\r\n", "\n");
        const target: DocDocumentTarget =
          version.kind === "html"
            ? { kind: "rendered", versionSeq: seq, path: file.path, locator: null }
            : { kind: "source", versionSeq: seq, path: file.path, locator: null };
        // Historical Markdown entrypoints use their retained rendering.
        if (version.kind === "html")
          text = await htmlText(
            file.renderedHash
              ? (await this.store.readFile(id, seq, file.path, true)).toString("utf8")
              : text,
          );
        add(`file:${file.path}`, file.path, text, target);
      }
    }
    this.db
      .transaction(() => {
        // A whole-doc deletion can commit while blob reads are in flight.
        if (
          !this.db
            .query(
              "SELECT 1 FROM doc_versions WHERE doc_id = ? AND seq = ? AND published_at IS NOT NULL",
            )
            .get(id, seq)
        )
          return;
        for (const doc of docs) this.put(doc);
        this.db.query("INSERT INTO doc_search_versions VALUES (?, ?, ?)").run(id, seq, skipped);
      })
      .immediate();
  }
  private syncMessages(docs: Doc[]): void {
    const names = new Map(
      this.store.projects().map((project) => [project.id, project.name ?? project.id]),
    );
    this.db
      .transaction(() => {
        for (const doc of docs) {
          this.put({
            key: doc.id,
            docId: doc.id,
            category: "doc",
            name: [
              doc.id,
              doc.title,
              doc.kind,
              doc.state,
              names.get(doc.projectId ?? ""),
              ...Object.values(doc.meta),
              doc.createdBy.sessionId,
            ].join(" "),
            body:
              doc.kind === "page"
                ? [doc.title, this.store.pages.text(doc.id)].filter(Boolean).join("\n")
                : (doc.title ?? doc.id),
            location: location(null),
          });
          for (const threads of this.conversations.list(doc.id)) {
            const original = threads.target;
            const seq = "versionSeq" in original ? original.versionSeq : null;
            const target =
              original.kind === "source" || original.kind === "rendered" || original.kind === "diff"
                ? original
                : null;
            this.put({
              key: threads.id,
              docId: doc.id,
              category: "thread",
              name: target?.path ?? "",
              body: threads.comments[0]!.body,
              location: { ...location(seq, target), threadId: threads.id },
            });
            for (const comment of threads.comments.slice(1))
              this.put({
                key: comment.id,
                docId: doc.id,
                category: "comment",
                name: "",
                body: comment.body,
                location: {
                  ...location(comment.context.versionSeq),
                  context: comment.context,
                  threadId: threads.id,
                  commentId: comment.id,
                },
              });
          }
        }
      })
      .immediate();
  }
  private filtered(options: DocSearchOptions): Doc[] {
    return this.store
      .list({
        tag: options.tag,
        tag_prefix: options.tag_prefix,
        untagged: options.untagged,
        state: options.state,
        kind: options.kind,
        projectId: options.project,
        projectIds: options.projects,
      })
      .filter((doc) => !options.attention || (doc.state === "active" && doc.unhandledCount > 0));
  }
  private async run(options: DocSearchOptions): Promise<DocSearchResponse> {
    const terms = docSearchTerms(options.q);
    if (!terms.length || options.q.length > SEARCH_QUERY_LENGTH)
      throw new DocError("Invalid search query");
    for (;;) {
      const pending = this.filtered(options).flatMap((doc) => {
        const versions = this.store.versions(doc.id);
        return (options.history === "all" ? versions : versions.slice(-1)).filter(
          (version) =>
            !this.db
              .query("SELECT 1 FROM doc_search_versions WHERE doc_id = ? AND version_seq = ?")
              .get(doc.id, version.seq),
        );
      });
      if (!pending.length) break;
      for (const version of pending) {
        try {
          await this.index(version);
        } catch (error) {
          if (!this.db.query("SELECT 1 FROM docs WHERE id = ?").get(version.docId)) continue;
          throw error;
        }
      }
    }
    const docs = this.filtered(options);
    this.syncMessages(docs);
    const ids = JSON.stringify(docs.map((doc) => doc.id));
    const clauses = ["doc_search_fts MATCH ?", "d.doc_id IN (SELECT value FROM json_each(?))"];
    const args = [terms.map((term) => `"${term}"*`).join(" AND "), ids];
    if (options.history !== "all")
      clauses.push(`(d.category IN ('doc','thread','comment') OR (d.version_seq = (
      SELECT MAX(seq) FROM doc_versions v WHERE v.doc_id = d.doc_id AND v.published_at IS NOT NULL) AND
      (d.category != 'content' OR d.doc_id NOT IN (SELECT document_id FROM document_pages))))`);
    const from = `FROM doc_search_fts JOIN doc_search_documents d ON d.id = doc_search_fts.rowid`;
    const counts = { all: 0, content: 0, conversation: 0 };
    for (const row of this.db
      .query<
        {
          category: string;
          n: number;
        },
        string[]
      >(
        `SELECT d.category, COUNT(*) AS n ${from} WHERE ${clauses.join(" AND ")} GROUP BY d.category`,
      )
      .all(...args)) {
      counts.all += row.n;
      counts[
        row.category === "thread" || row.category === "comment" ? "conversation" : "content"
      ] += row.n;
    }
    if (options.type === "conversation") clauses.push("d.category IN ('thread','comment')");
    if (options.type === "content") clauses.push("d.category NOT IN ('thread','comment')");
    const total = counts[options.type ?? "all"];
    const limit = options.limit ?? 50,
      offset = options.offset ?? 0;
    const rows = this.db
      .query<
        {
          key: string;
          doc_id: string;
          category: Document["category"];
          body: string;
          location_json: string;
        },
        (string | number)[]
      >(`SELECT d.key, d.doc_id, d.category, d.body, d.location_json ${from}
       WHERE ${clauses.join(" AND ")} ORDER BY bm25(doc_search_fts, 3, 1), d.doc_id, d.version_seq DESC, d.key LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    const matches = rows.map((row) => {
      const loc: Location = JSON.parse(row.location_json);
      return {
        ...loc,
        id: row.key,
        docId: row.doc_id,
        category: row.category,
        snippet: searchSnippet(row.body, terms),
        target:
          row.category === "content" ? searchMatchTarget(loc.target, row.body, terms) : loc.target,
      };
    });
    const found = new Set(matches.map((match) => match.docId));
    const skippedFiles = this.db
      .query<
        {
          n: number;
        },
        [string]
      >(`SELECT COALESCE(SUM(skipped_files), 0) AS n FROM doc_search_versions s
      WHERE doc_id IN (SELECT value FROM json_each(?)) ${
        options.history === "all"
          ? ""
          : `AND version_seq = (
        SELECT MAX(seq) FROM doc_versions v WHERE v.doc_id = s.doc_id AND v.published_at IS NOT NULL)`
      }`)
      .get(ids)!.n;
    return {
      matches,
      docs: docs.filter((doc) => found.has(doc.id)),
      counts,
      total,
      nextOffset: offset + matches.length < total ? offset + matches.length : null,
      skippedFiles,
    };
  }
}
