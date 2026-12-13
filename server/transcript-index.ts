import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { AppError } from "../shared/contracts.ts";
import {
  TRANSCRIPT_ENTRY_RAW_MAX,
  type TranscriptEntry,
  type TranscriptEntryDetail,
  type TranscriptEntryKind,
  type TranscriptEntryPage,
  type TranscriptFile,
  type TranscriptSearchHit,
  type TranscriptSearchPage,
} from "../shared/transcript-entries.ts";
import { sessionTopic, transcriptTopic } from "./change-topics.ts";
import {
  type DecodeResult,
  type DecodeSpan,
  type DecodeState,
  type HashJob,
  type HashResult,
  openTranscriptIndex,
  type TranscriptEntryRow,
} from "./transcript-decode.ts";
import { transcriptDecoder } from "./transcript-decoders.ts";
import type { IndexRequest } from "./transcript-index-worker.ts";
import type { Workspace } from "./workspace.ts";

const quietMilliseconds = 1000,
  settledMilliseconds = 60000;
interface IndexedFile {
  id: string;
  machine_id: string;
  harness: string;
  path: string;
  generation: number;
  session_id: string;
  length: number;
  source_mtime: number | null;
  cwd: string | null;
  deleted_at: string | null;
}

type Input = Record<string, unknown>;
type Value = string | number;
const conversation: TranscriptEntryKind[] = [
  "user_message",
  "agent_message",
  "thinking",
  "tool_call",
  "tool_result",
  "system",
  "compaction",
  "summary",
];
const currentFiles = `f.deleted_at IS NULL AND f.generation=(SELECT MAX(generation) FROM transcript_files g
  WHERE g.machine_id=f.machine_id AND g.harness=f.harness AND g.path=f.path)`;
const listed = (values: readonly Value[]) => JSON.stringify(values);
function entry(row: TranscriptEntryRow, textLimit: number): TranscriptEntry {
  return {
    id: row.id,
    file_id: row.file_id,
    at: row.at,
    kind: row.kind,
    turn: row.turn,
    tool_name: row.tool_name,
    tool_call_id: row.tool_call_id,
    is_error: row.is_error === null ? null : !!row.is_error,
    model: row.model,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    text: row.text === null ? null : row.text.slice(0, textLimit),
    text_length: row.text?.length ?? 0,
    meta: row.meta ? JSON.parse(row.meta) : null,
  };
}
const quoted = (query: string) =>
  query
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" ");

function workerSpecifiers(): (string | URL)[] {
  const path = import.meta.path;
  return path.includes("$bunfs") || path.includes("~BUN")
    ? ["./transcript-index-worker.ts", "./server/transcript-index-worker.ts"]
    : [new URL("./transcript-index-worker.ts", import.meta.url)];
}

export class TranscriptIndex {
  private reader: Database | null = null;
  private worker: Worker | null = null;
  private quiet = new Map<string, ReturnType<typeof setTimeout>>();
  private queue = new Set<string>();
  private settling = new Map<string, ReturnType<typeof setTimeout>>();
  private unhashed = new Set<string>();
  private forgetting: string[] = [];
  private running: { request: IndexRequest; file: IndexedFile | null } | null = null;
  private specifiers = workerSpecifiers();
  private answered = false;
  private settled: (() => void)[] = [];
  private sequence = 0;
  private started = false;
  constructor(
    private w: Workspace,
    readonly path: string,
  ) {}
  get db() {
    if (!this.reader) {
      this.reader = this.w.options.readOnly
        ? new Database(this.path, { readonly: true, strict: true })
        : openTranscriptIndex(this.path);
      this.reader.exec("PRAGMA query_only=1");
    }
    return this.reader;
  }
  start() {
    this.started = true;
    const decoded = new Map(
      this.db
        .query<Pick<DecodeState, "file_id" | "decoder" | "decoder_version" | "seen_length">, []>(
          "SELECT file_id,decoder,decoder_version,seen_length FROM transcript_decode",
        )
        .all()
        .map((state) => [state.file_id, state]),
    );
    for (const file of this.w.all<Pick<IndexedFile, "id" | "harness" | "path" | "length">>(
      `SELECT f.id,f.harness,f.path,f.length FROM transcript_files f WHERE f.deleted_at IS NULL AND f.generation=
         (SELECT MAX(generation) FROM transcript_files g WHERE g.machine_id=f.machine_id AND g.harness=f.harness AND g.path=f.path)
       ORDER BY f.received_at DESC`,
    )) {
      const state = decoded.get(file.id),
        decoder = transcriptDecoder(file.harness, file.path);
      decoded.delete(file.id);
      if (
        state?.seen_length !== file.length ||
        state.decoder !== (decoder?.name ?? "none") ||
        state.decoder_version !== (decoder?.version ?? 0)
      )
        this.queue.add(file.id);
    }
    this.forget([...decoded.keys()]);
    for (const file of this.w.all<{ id: string }>(
      `SELECT f.id FROM transcript_files f WHERE ${currentFiles} AND f.kind='log' AND f.length>0 AND f.content_length!=f.length ORDER BY f.received_at DESC`,
    ))
      this.unhashed.add(file.id);
    this.pump();
  }
  changed(fileId: string) {
    if (!this.started) return;
    clearTimeout(this.quiet.get(fileId));
    const timer = setTimeout(() => {
      this.quiet.delete(fileId);
      this.queue.add(fileId);
      this.pump();
    }, quietMilliseconds);
    timer.unref();
    this.quiet.set(fileId, timer);
    clearTimeout(this.settling.get(fileId));
    const settled = setTimeout(() => {
      this.settling.delete(fileId);
      this.unhashed.add(fileId);
      this.pump();
    }, settledMilliseconds);
    settled.unref();
    this.settling.set(fileId, settled);
  }
  forget(fileIds: string[]) {
    if (!this.started || !fileIds.length) return;
    this.forgetting.push(...fileIds);
    this.pump();
  }
  flush() {
    for (const [fileId, timer] of this.quiet) {
      clearTimeout(timer);
      this.queue.add(fileId);
    }
    this.quiet.clear();
    for (const [fileId, timer] of this.settling) {
      clearTimeout(timer);
      this.unhashed.add(fileId);
    }
    this.settling.clear();
    return new Promise<void>((resolve) => {
      this.settled.push(resolve);
      this.pump();
    });
  }
  stop() {
    this.started = false;
    for (const timer of this.quiet.values()) clearTimeout(timer);
    this.quiet.clear();
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.settling.clear();
    this.unhashed.clear();
    this.queue.clear();
    this.forgetting = [];
    this.running = null;
    this.worker?.terminate();
    this.worker = null;
    this.reader?.close();
    this.reader = null;
    for (const done of this.settled.splice(0)) done();
  }
  read(name: string, a: Input) {
    if (name === "session_transcript_entries") return this.entries(a);
    if (name === "transcripts_entry") return this.entry(a);
    return this.search(a);
  }
  sources(session: string) {
    const groups = new Map<string, TranscriptFile[]>();
    for (const file of this.files(session)) {
      const key = `${file.machine_id}:${file.harness}`;
      groups.set(key, [...(groups.get(key) ?? []), file]);
    }
    return [...groups].map(([key, group]) => ({
      id: `mirror:${key}`,
      session_id: session,
      kind: "native_mirror",
      coverage: "complete",
      machine_id: group[0]?.machine_id,
      harness: group[0]?.harness,
      files: group.length,
      bytes: group.reduce((total, file) => total + file.length, 0),
      decoded_bytes: group.reduce((total, file) => total + file.decoded_through, 0),
      received_at: group
        .map((file) => file.received_at)
        .sort()
        .at(-1),
    }));
  }
  private files(session: string, ids?: string[]): TranscriptFile[] {
    const files = this.w.all<Omit<TranscriptFile, "decoded_through">>(
      `SELECT f.id,f.session_id,f.machine_id,f.harness,f.path,f.length,f.received_at FROM transcript_files f
       WHERE ${currentFiles} AND ${ids ? "f.id IN (SELECT value FROM json_each(?))" : "f.session_id IN (SELECT member_id FROM session_members WHERE session_id=?)"}
       ORDER BY f.created_at,f.id`,
      ids ? listed(ids) : session,
    );
    const decoded = new Map(
      this.db
        .query<{ file_id: string; decoded_through: number }, [string]>(
          "SELECT file_id,decoded_through FROM transcript_decode WHERE file_id IN (SELECT value FROM json_each(?))",
        )
        .all(listed(files.map((file) => file.id)))
        .map((state) => [state.file_id, state.decoded_through]),
    );
    return files.map((file) => ({ ...file, decoded_through: decoded.get(file.id) ?? 0 }));
  }
  private entries(a: Input): TranscriptEntryPage {
    const session = this.w.sessions.get(String(a.target_session_id)),
      files = this.files(session.id),
      descending = a.order === "desc",
      limit = Number(a.limit),
      cursor = /^(.*)\|(\d+)$/.exec(typeof a.cursor === "string" ? a.cursor : ""),
      where = [
        "file_id IN (SELECT value FROM json_each(?))",
        "kind IN (SELECT value FROM json_each(?))",
      ],
      values: Value[] = [
        listed(files.map((file) => file.id)),
        listed((a.kinds as TranscriptEntryKind[] | undefined) ?? conversation),
      ];
    if (a.cursor !== undefined && !cursor)
      throw new AppError("invalid_cursor", "Use next_cursor from the previous page");
    if (cursor) {
      const [, at = "", id = "0"] = cursor;
      if (!at) where.push(descending ? "(at IS NULL AND id<?)" : "(at IS NOT NULL OR id>?)");
      else {
        where.push(
          descending ? "(at IS NULL OR at<? OR (at=? AND id<?))" : "(at>? OR (at=? AND id>?))",
        );
        values.push(at, at);
      }
      values.push(Number(id));
    }
    const direction = descending ? "DESC" : "ASC",
      rows = this.db
        .query<TranscriptEntryRow, Value[]>(
          `SELECT * FROM transcript_entries WHERE ${where.join(" AND ")} ORDER BY at ${direction},id ${direction} LIMIT ?`,
        )
        .all(...values, limit + 1),
      items = rows.slice(0, limit),
      last = items.at(-1);
    return {
      items: items.map((row) => entry(row, Number(a.text_limit))),
      files,
      next_cursor: rows.length > limit && last ? `${last.at ?? ""}|${last.id}` : null,
    };
  }
  private entry(a: Input): TranscriptEntryDetail {
    const row = this.db
        .query<TranscriptEntryRow, [number]>("SELECT * FROM transcript_entries WHERE id=?")
        .get(Number(a.entry_id)),
      file = row && this.files("", [row.file_id])[0],
      stored =
        file &&
        this.w.one<{ machine_id: string; harness: string; path: string; generation: number }>(
          "SELECT machine_id,harness,path,generation FROM transcript_files WHERE id=?",
          file.id,
        );
    if (!row || !file || !stored || !this.w.access.session(file.session_id) || !this.w.mirror)
      throw new AppError("not_found", "Transcript entry not found", 404);
    const detail: TranscriptEntryDetail = {
      ...entry(row, Number.MAX_SAFE_INTEGER),
      session_id: this.w.sessions.canonicalId(file.session_id),
      file,
      raw_length: row.raw_length,
    };
    if (a.raw) {
      const length = Math.min(row.raw_length, TRANSCRIPT_ENTRY_RAW_MAX),
        bytes = Buffer.allocUnsafe(length),
        fd = openSync(this.w.mirror.locate(stored), "r");
      try {
        detail.raw = bytes.toString("utf8", 0, readSync(fd, bytes, 0, length, row.raw_offset));
      } finally {
        closeSync(fd);
      }
    }
    return detail;
  }
  private search(a: Input): TranscriptSearchPage {
    const scope = this.w.access.sessionSql("s"),
      narrowed = ["project_id", "machine_id", "target_session_id", "harness"].some(
        (field) => a[field] !== undefined,
      ),
      where = ["transcript_fts MATCH ?"],
      values: Value[] = [];
    if (narrowed || this.w.access.restricted) {
      const filters = [currentFiles, `(${scope.sql})`],
        given: Value[] = [...scope.args];
      if (a.machine_id !== undefined) {
        filters.push("f.machine_id=?");
        given.push(String(a.machine_id));
      }
      if (a.harness !== undefined) {
        filters.push("f.harness=?");
        given.push(String(a.harness));
      }
      if (a.target_session_id !== undefined) {
        filters.push("COALESCE(s.merged_into,s.id)=?");
        given.push(this.w.sessions.get(String(a.target_session_id)).id);
      }
      if (a.project_id !== undefined) {
        filters.push(
          "EXISTS(SELECT 1 FROM session_projects sp JOIN session_members m ON m.member_id=sp.session_id JOIN projects p ON p.id=sp.project_id WHERE m.session_id=COALESCE(s.merged_into,s.id) AND (p.id=? OR p.name=? OR p.slug=?))",
        );
        given.push(String(a.project_id), String(a.project_id), String(a.project_id));
      }
      where.push("e.file_id IN (SELECT value FROM json_each(?))");
      values.push(
        listed(
          this.w
            .all<{ id: string }>(
              `SELECT f.id FROM transcript_files f JOIN agent_sessions s ON s.id=f.session_id WHERE ${filters.join(" AND ")}`,
              ...given,
            )
            .map((file) => file.id),
        ),
      );
    }
    if (a.kinds !== undefined) {
      where.push("e.kind IN (SELECT value FROM json_each(?))");
      values.push(listed(a.kinds as TranscriptEntryKind[]));
    }
    for (const [field, clause] of [
      ["tool_name", "e.tool_name=?"],
      ["after", "e.at>=?"],
      ["before", "e.at<?"],
    ] as const)
      if (a[field] !== undefined) {
        where.push(clause);
        values.push(
          field === "tool_name" ? String(a[field]) : new Date(String(a[field])).toISOString(),
        );
      }
    const limit = Number(a.limit),
      offset = Number(a.cursor),
      find = (query: string) =>
        this.db
          .query<TranscriptEntryRow & { snippet: string }, Value[]>(
            `SELECT e.*,snippet(transcript_fts,0,'','','…',32) snippet FROM transcript_fts JOIN transcript_entries e ON e.id=transcript_fts.rowid
             WHERE ${where.join(" AND ")} ORDER BY ${a.sort === "recent" ? "e.at DESC,e.id DESC" : "rank,e.id"} LIMIT ? OFFSET ?`,
          )
          .all(query, ...values, limit + 1, offset);
    let rows: ReturnType<typeof find>;
    try {
      rows = find(String(a.query));
    } catch {
      rows = find(quoted(String(a.query)));
    }
    const files = new Map(
        this.w
          .all<{
            id: string;
            session_id: string;
            machine_id: string;
            harness: string;
            path: string;
          }>(
            "SELECT id,session_id,machine_id,harness,path FROM transcript_files WHERE id IN (SELECT value FROM json_each(?))",
            listed([...new Set(rows.map((row) => row.file_id))]),
          )
          .map((file) => [file.id, file]),
      ),
      sessions = new Map<string, { id: string; label: string | null; project_ids: string[] }>(),
      items: TranscriptSearchHit[] = [];
    for (const row of rows.slice(0, limit)) {
      const file = files.get(row.file_id);
      if (!file) continue;
      let session = sessions.get(file.session_id);
      if (!session) {
        const found = this.w.sessions.get(file.session_id);
        session = { id: found.id, label: found.label, project_ids: found.project_ids ?? [] };
        sessions.set(file.session_id, session);
      }
      items.push({
        entry_id: row.id,
        session_id: session.id,
        session_label: session.label,
        project_ids: session.project_ids,
        machine_id: file.machine_id,
        harness: file.harness,
        path: file.path,
        at: row.at,
        kind: row.kind,
        tool_name: row.tool_name,
        is_error: row.is_error === null ? null : !!row.is_error,
        snippet: row.snippet,
      });
    }
    return { items, next_cursor: rows.length > limit ? offset + limit : null };
  }
  private pump() {
    if (this.running) return;
    const forgotten = this.forgetting.splice(0, 500);
    if (forgotten.length) return this.post({ forget: forgotten }, null);
    const [fileId] = this.queue;
    if (fileId === undefined) {
      for (const unhashed of this.unhashed) {
        this.unhashed.delete(unhashed);
        const stored = this.w.one<IndexedFile>(
          `SELECT f.id,f.machine_id,f.harness,f.path,f.generation,f.session_id,f.length,f.source_mtime,f.cwd,f.deleted_at
           FROM transcript_files f WHERE f.id=? AND ${currentFiles} AND f.kind='log' AND f.length>0 AND f.content_length!=f.length`,
          unhashed,
        );
        if (stored && this.w.mirror)
          return this.post(
            {
              hash: {
                file_id: stored.id,
                location: this.w.mirror.locate(stored),
                length: stored.length,
              },
            },
            null,
          );
      }
      for (const done of this.settled.splice(0)) done();
      return;
    }
    this.queue.delete(fileId);
    const file = this.w.one<IndexedFile>(
      "SELECT id,machine_id,harness,path,generation,session_id,length,source_mtime,cwd,deleted_at FROM transcript_files WHERE id=?",
      fileId,
    );
    const generations = file
      ? this.w.all<{ id: string; generation: number }>(
          "SELECT id,generation FROM transcript_files WHERE machine_id=? AND harness=? AND path=? AND id!=?",
          file.machine_id,
          file.harness,
          file.path,
          file.id,
        )
      : [];
    if (
      !file ||
      file.deleted_at ||
      !file.length ||
      !this.w.mirror ||
      generations.some((other) => other.generation > file.generation)
    )
      return this.post({ forget: [fileId] }, null);
    this.post(
      {
        decode: {
          file_id: file.id,
          harness: file.harness,
          path: file.path,
          length: file.length,
          location: this.w.mirror.locate(file),
          source_mtime: file.source_mtime,
          superseded: generations.map((other) => other.id),
        },
      },
      file,
    );
  }
  private post(
    work:
      | { decode: Extract<IndexRequest, { decode: unknown }>["decode"] }
      | { forget: string[] }
      | { hash: HashJob },
    file: IndexedFile | null,
  ) {
    this.running = { request: { id: ++this.sequence, index: this.path, ...work }, file };
    this.send();
  }
  private send() {
    if (!this.running) return;
    try {
      this.worker ??= this.spawn();
      this.worker.postMessage(this.running.request);
    } catch (error) {
      this.failed(error);
    }
  }
  private spawn() {
    const [specifier] = this.specifiers;
    if (specifier === undefined) throw new Error("No transcript index worker is available");
    const worker = new Worker(specifier) as Worker & { unref(): void };
    worker.addEventListener("message", (event) => {
      const reply = (event as MessageEvent).data as {
          id: number;
          result?: DecodeResult;
          hashed?: HashResult;
          error?: string;
        },
        running = this.running;
      this.answered = true;
      if (running?.request.id !== reply.id) return;
      this.running = null;
      if (reply.error) console.error(`Transcript decode failed: ${reply.error}`);
      else if (reply.hashed) this.w.mirror?.hashed(reply.hashed);
      else if (reply.result && running.file) this.decoded(running.file, reply.result);
      this.pump();
    });
    worker.addEventListener("error", (event) => {
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.answered) return this.failed((event as ErrorEvent).message);
      this.specifiers.shift();
      if (this.specifiers.length) return this.send();
      this.failed((event as ErrorEvent).message);
    });
    worker.unref();
    return worker;
  }
  private failed(error: unknown) {
    console.error(
      `Transcript index worker failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (!this.running) return;
    this.running = null;
    if (this.answered) queueMicrotask(() => this.pump());
    else this.stop();
  }
  private decoded(file: IndexedFile, result: DecodeResult) {
    try {
      const session = this.w.sessions.canonicalId(file.session_id),
        span = this.db
          .query<DecodeSpan, [string]>(
            "SELECT MIN(first_at) first_at,MAX(last_at) last_at FROM transcript_decode WHERE file_id IN (SELECT value FROM json_each(?))",
          )
          .get(listed(this.files(session).map((stored) => stored.id)));
      this.w.sessions.describe(file.session_id, file.machine_id, {
        label: result.title,
        cwd: file.cwd ?? result.cwd,
        first_at: span?.first_at ?? null,
        last_at: span?.last_at ?? null,
      });
    } catch (error) {
      console.error(
        `Transcript session details failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (result.added)
      this.w.onChange(
        "sessions",
        sessionTopic(this.w, file.session_id),
        transcriptTopic(this.w, file.session_id),
      );
  }
}
