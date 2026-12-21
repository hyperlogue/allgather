import type { Database } from "bun:sqlite";
import type { Block, PartialBlock } from "@blocknote/core";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import * as Y from "yjs";
import { AppError } from "../shared/contracts.ts";
import type { DocActor } from "../shared/docs.ts";
import { hashBytes } from "./blobs.ts";
import type { DocStore } from "./doc-store.ts";

export type PageEdit =
  | { op: "insert"; block: PartialBlock; after: string | null; parent?: string }
  | { op: "update"; id: string; block: PartialBlock }
  | { op: "delete"; id: string }
  | { op: "move"; id: string; after: string | null; parent?: string };

const maxBytes = 4 * 1024 * 1024;
let codec: ServerBlockNoteEditor | undefined;
function editor() {
  codec ??= ServerBlockNoteEditor.create();
  return codec;
}
function load(state: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
}
function decode(input: string) {
  const bytes = Buffer.from(input, "base64");
  if (bytes.toString("base64") !== input || !bytes.length)
    throw new AppError("invalid_page", "Invalid collaborative data");
  return bytes;
}
function locate(
  blocks: PartialBlock[],
  id: string,
): { list: PartialBlock[]; index: number } | undefined {
  for (const [index, block] of blocks.entries()) {
    if (block.id === id) return { list: blocks, index };
    if (block.children) {
      const next = locate(block.children, id);
      if (next) return next;
    }
  }
}
function find(blocks: PartialBlock[], id: string) {
  const match = locate(blocks, id);
  if (!match) throw new AppError("unknown_block", `Unknown block ${id}`, 409);
  return match;
}
function place(blocks: PartialBlock[], block: PartialBlock, after: string | null, parent?: string) {
  const owner = parent ? find(blocks, parent) : undefined;
  if (owner) owner.list[owner.index].children ??= [];
  const list = owner?.list[owner.index].children ?? blocks;
  const index = after === null ? -1 : list.findIndex((b) => b.id === after);
  if (after !== null && index < 0)
    throw new AppError("unknown_block", "The preceding block is outside this parent");
  list.splice(index + 1, 0, block);
}
function validate(blocks: Block[]) {
  const ids = new Set<string>();
  function walk(items: Block[], depth: number) {
    if (depth > 64) throw new AppError("invalid_page", "Page nesting exceeds 64 levels");
    for (const b of items) {
      if (!b.id || ids.has(b.id) || ids.size >= 10000)
        throw new AppError(
          "invalid_page",
          "A Page supports up to 10,000 uniquely identified blocks",
        );
      ids.add(b.id);
      walk(b.children, depth + 1);
    }
  }
  walk(blocks, 0);
}
type Row = { state: Uint8Array; revision: number };
export class LibraryPages {
  constructor(
    private db: Database,
    private store: DocStore,
    private clock: () => string,
  ) {}
  create(id: string, blocks: PartialBlock[] = [{ type: "paragraph" }]) {
    const doc = editor().blocksToYDoc(
      blocks.map((block) => ({ id: crypto.randomUUID(), ...block })),
    );
    this.db.query("INSERT INTO document_pages VALUES(?,0,?)").run(id, Y.encodeStateAsUpdate(doc));
  }
  private row(id: string, seq?: number) {
    if (this.store.get(id).kind !== "page")
      throw new AppError("invalid_kind", "This document is not a Page");
    const row =
      seq === undefined
        ? this.db
            .query<Row, [string]>("SELECT revision,state FROM document_pages WHERE document_id=?")
            .get(id)
        : this.db
            .query<Row, [string, number]>(
              "SELECT revision,state FROM page_snapshots WHERE document_id=? AND seq=?",
            )
            .get(id, seq);
    if (!row) throw new AppError("not_found", "Page state not found", 404);
    return row;
  }
  read(id: string, seq?: number, vector?: string) {
    const row = this.row(id, seq),
      doc = load(row.state);
    return {
      revision: row.revision,
      hash: hashBytes(row.state),
      blocks: editor().yDocToBlocks(doc),
      state: Buffer.from(vector ? Y.encodeStateAsUpdate(doc, decode(vector)) : row.state).toString(
        "base64",
      ),
      vector: Buffer.from(Y.encodeStateVector(doc)).toString("base64"),
    };
  }
  text(id: string, seq?: number) {
    if (seq === undefined) {
      const cached = this.db
        .query<{ body: string }, [string]>(
          "SELECT body FROM page_search_text s JOIN document_pages p ON p.document_id=s.doc_id AND p.revision=s.revision WHERE doc_id=?",
        )
        .get(id);
      if (cached) return cached.body;
    }
    const row = this.row(id, seq);
    const words: string[] = [];
    function visit(value: unknown) {
      if (Array.isArray(value)) {
        for (const child of value) visit(child);
        return;
      }
      if (!value || typeof value !== "object") return;
      const v = value as Record<string, unknown>;
      if (typeof v.text === "string") words.push(v.text);
      for (const field of ["content", "rows", "cells", "children"]) visit(v[field]);
    }
    visit(editor().yDocToBlocks(load(row.state)));
    const body = words.join(" ");
    if (seq === undefined)
      this.db
        .query("INSERT OR REPLACE INTO page_search_text VALUES(?,?,?)")
        .run(id, row.revision, body);
    return body;
  }
  blockAnchor(id: string, blockId: string, snapshot?: number) {
    const row = this.row(id, snapshot);
    find(editor().yDocToBlocks(load(row.state)), blockId);
    return { blockId, revision: row.revision, snapshot: snapshot ?? null };
  }
  revisions(id: string) {
    return this.db
      .query<{ current: number; saved: number | null }, [string]>(
        "SELECT revision AS current,(SELECT revision FROM page_snapshots WHERE document_id=p.document_id ORDER BY seq DESC LIMIT 1) AS saved FROM document_pages p WHERE document_id=?",
      )
      .get(id);
  }
  private working(id: string, expected?: number) {
    this.store.requireActive(id);
    const row = this.row(id);
    if (expected !== undefined && row.revision !== expected)
      throw new AppError("revision_conflict", `Page is now at revision ${row.revision}`, 409, {
        revision: row.revision,
      });
    return row;
  }
  private save(id: string, row: Row, doc: Y.Doc, advance = false) {
    const bytes = Buffer.from(Y.encodeStateAsUpdate(doc));
    if (bytes.length > maxBytes)
      throw new AppError("page_limit", "The shared Page exceeds 4 MiB", 413);
    validate(editor().yDocToBlocks(doc));
    const changed = advance || !bytes.equals(row.state);
    if (changed) {
      this.db
        .query("UPDATE document_pages SET revision=revision+1,state=? WHERE document_id=?")
        .run(bytes, id);
      this.db.query("UPDATE docs SET updated_at=? WHERE id=?").run(this.clock(), id);
    }
    return {
      revision: row.revision + Number(changed),
      vector: Buffer.from(Y.encodeStateVector(doc)).toString("base64"),
    };
  }
  sync(id: string, update: string) {
    const row = this.working(id),
      doc = load(row.state);
    try {
      Y.applyUpdate(doc, decode(update));
      return this.save(id, row, doc);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError("invalid_page", "Malformed collaborative Page update");
    }
  }
  private replace(doc: Y.Doc, blocks: PartialBlock[]) {
    try {
      const normalized = editor().yDocToBlocks(
        editor().blocksToYDoc(blocks.length ? blocks : [{ type: "paragraph" }]),
      );
      validate(normalized);
      editor().blocksToYXmlFragment(normalized, doc.getXmlFragment("prosemirror"));
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError("invalid_page", "Invalid Page blocks");
    }
  }
  edit(id: string, revision: number, edits: PageEdit[]) {
    const row = this.working(id, revision),
      doc = load(row.state);
    const blocks: PartialBlock[] = editor().yDocToBlocks(doc);
    for (const edit of edits) {
      if (edit.op === "insert") {
        place(blocks, edit.block, edit.after, edit.parent);
        continue;
      }
      const { list, index } = find(blocks, edit.id);
      if (edit.op === "update") {
        list[index] = { ...list[index], ...edit.block, id: edit.id } as PartialBlock;
        continue;
      }
      const [block] = list.splice(index, 1);
      if (edit.op === "move") place(blocks, block, edit.after, edit.parent);
    }
    this.replace(doc, blocks);
    return this.save(id, row, doc);
  }
  snapshot(id: string, expected: number, actor: DocActor, key: string, label?: string) {
    const row = this.working(id, expected),
      now = this.clock();
    const previous = this.db
      .query<{ seq: number }, [string, number]>(
        "SELECT seq FROM page_snapshots WHERE document_id=? AND revision=? ORDER BY seq DESC LIMIT 1",
      )
      .get(id, expected);
    if (previous) return this.store.version(id, previous.seq);
    const { seq } = this.db
      .query<{ seq: number }, [string, string]>(
        "UPDATE docs SET next_seq=next_seq+1,updated_at=? WHERE id=? RETURNING next_seq-1 AS seq",
      )
      .get(now, id)!;
    this.db
      .query(
        "INSERT INTO doc_versions(doc_id,seq,kind,publication_key,content_hash,label,published_by,publisher_session_id,created_at) VALUES(?,?,'page',?,?,?,?,?,?)",
      )
      .run(id, seq, key, hashBytes(row.state), label ?? null, actor.role, actor.sessionId, now);
    this.db
      .query("INSERT INTO page_snapshots VALUES(?,?,?,?)")
      .run(id, seq, row.revision, row.state);
    this.db
      .query("UPDATE doc_versions SET published_at=? WHERE doc_id=? AND seq=?")
      .run(now, id, seq);
    return this.store.version(id, seq);
  }
  restore(id: string, expected: number, seq: number) {
    const working = this.working(id, expected),
      snapshot = this.row(id, seq),
      doc = load(working.state);
    this.replace(doc, editor().yDocToBlocks(load(snapshot.state)));
    return this.save(id, working, doc, true);
  }
  copy(source: string, seq: number, destination: string) {
    const row = this.row(source, seq);
    this.db
      .query("UPDATE document_pages SET state=?,revision=0 WHERE document_id=?")
      .run(row.state, destination);
    this.db.query("INSERT INTO page_snapshots VALUES(?,1,0,?)").run(destination, row.state);
  }
}
