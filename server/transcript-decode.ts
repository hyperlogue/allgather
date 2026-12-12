import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, fstatSync, openSync, readSync } from "node:fs";
import {
  TRANSCRIPT_ENTRY_TEXT_MAX,
  type TranscriptEntryKind,
} from "../shared/transcript-entries.ts";
import { type DecodedEntry, transcriptDecoder } from "./transcript-decoders.ts";

const sliceBytes = 2 * 1024 * 1024,
  lineMaxBytes = 256 * 1024 * 1024,
  opaqueHeadBytes = 64,
  binaryProbeBytes = 8192;

export interface DecodeJob {
  file_id: string;
  harness: string;
  path: string;
  length: number;
  location: string;
  source_mtime: number | null;
  superseded: string[];
}
export interface DecodeState {
  file_id: string;
  decoder: string;
  decoder_version: number;
  decoded_through: number;
  seen_length: number;
  lines: number;
  entries: number;
  first_at: string | null;
  last_at: string | null;
  context: string;
  updated_at: string;
}
export interface TranscriptEntryRow {
  id: number;
  file_id: string;
  line: number;
  part: number;
  raw_offset: number;
  raw_length: number;
  at: string | null;
  kind: TranscriptEntryKind;
  native_id: string | null;
  turn: string | null;
  tool_name: string | null;
  tool_call_id: string | null;
  is_error: number | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  text: string | null;
  meta: string | null;
}
export interface DecodeResult {
  file_id: string;
  added: number;
  title: string | null;
  cwd: string | null;
}
export interface DecodeSpan {
  first_at: string | null;
  last_at: string | null;
}

export function openTranscriptIndex(path: string) {
  const db = new Database(path, { create: true, strict: true });
  try {
    chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000;");
    const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
    if (user_version < 1)
      db.transaction(() =>
        db.exec(`
      CREATE TABLE transcript_decode(file_id TEXT PRIMARY KEY, decoder TEXT NOT NULL, decoder_version INTEGER NOT NULL,
        decoded_through INTEGER NOT NULL DEFAULT 0, seen_length INTEGER NOT NULL DEFAULT 0, lines INTEGER NOT NULL DEFAULT 0,
        entries INTEGER NOT NULL DEFAULT 0, first_at TEXT, last_at TEXT, context TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL);
      CREATE TABLE transcript_entries(id INTEGER PRIMARY KEY, file_id TEXT NOT NULL, line INTEGER NOT NULL, part INTEGER NOT NULL,
        raw_offset INTEGER NOT NULL, raw_length INTEGER NOT NULL, at TEXT, kind TEXT NOT NULL, native_id TEXT, turn TEXT,
        tool_name TEXT, tool_call_id TEXT, is_error INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
        text TEXT, meta TEXT, UNIQUE(file_id,line,part));
      CREATE INDEX transcript_entries_at ON transcript_entries(at);
      CREATE INDEX transcript_entries_file_at ON transcript_entries(file_id,at,id);
      CREATE INDEX transcript_entries_tool ON transcript_entries(tool_name,at) WHERE tool_name IS NOT NULL;
      CREATE INDEX transcript_entries_call ON transcript_entries(tool_call_id) WHERE tool_call_id IS NOT NULL;
      CREATE VIRTUAL TABLE transcript_fts USING fts5(text, tool_name, content='transcript_entries', content_rowid='id');
      CREATE TRIGGER transcript_entries_indexed AFTER INSERT ON transcript_entries WHEN new.text IS NOT NULL BEGIN
        INSERT INTO transcript_fts(rowid,text,tool_name) VALUES(new.id,new.text,new.tool_name); END;
      CREATE TRIGGER transcript_entries_removed AFTER DELETE ON transcript_entries WHEN old.text IS NOT NULL BEGIN
        INSERT INTO transcript_fts(transcript_fts,rowid,text,tool_name) VALUES('delete',old.id,old.text,old.tool_name); END;
      PRAGMA user_version=1;
    `),
      ).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function forgetTranscriptFile(db: Database, fileId: string) {
  db.transaction(() => {
    db.query("DELETE FROM transcript_entries WHERE file_id=?").run(fileId);
    db.query("DELETE FROM transcript_decode WHERE file_id=?").run(fileId);
  }).immediate();
}

function readAt(fd: number, offset: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const read = readSync(fd, buffer, filled, length - filled, offset + filled);
    if (!read) break;
    filled += read;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

export interface HashJob {
  file_id: string;
  location: string;
  length: number;
}
export interface HashResult extends Omit<HashJob, "location"> {
  sha256: string;
}
export function hashTranscriptFile(job: HashJob): HashResult {
  const fd = openSync(job.location, "r"),
    hash = createHash("sha256");
  try {
    const length = Math.min(job.length, fstatSync(fd).size);
    for (let offset = 0; offset < length; ) {
      const block = readAt(fd, offset, Math.min(sliceBytes, length - offset));
      if (!block.length) break;
      hash.update(block);
      offset += block.length;
    }
    return { file_id: job.file_id, length, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

export function decodeTranscriptFile(db: Database, job: DecodeJob, now: string): DecodeResult {
  for (const id of job.superseded) forgetTranscriptFile(db, id);
  const decoder = transcriptDecoder(job.harness, job.path),
    named = { name: decoder?.name ?? "none", version: decoder?.version ?? 0 };
  let state = db
    .query<DecodeState, [string]>("SELECT * FROM transcript_decode WHERE file_id=?")
    .get(job.file_id);
  if (
    state &&
    (state.decoder !== named.name ||
      state.decoder_version !== named.version ||
      job.length < state.decoded_through)
  ) {
    forgetTranscriptFile(db, job.file_id);
    state = null;
  }
  state ??= {
    file_id: job.file_id,
    decoder: named.name,
    decoder_version: named.version,
    decoded_through: 0,
    seen_length: -1,
    lines: 0,
    entries: 0,
    first_at: null,
    last_at: null,
    context: "{}",
    updated_at: now,
  };
  const context = JSON.parse(state.context) as Record<string, unknown>,
    progress = state,
    before = state.entries;
  const save = db.query(
      `INSERT INTO transcript_decode(file_id,decoder,decoder_version,decoded_through,seen_length,lines,entries,first_at,last_at,context,updated_at)
       VALUES($file_id,$decoder,$decoder_version,$decoded_through,$seen_length,$lines,$entries,$first_at,$last_at,$context,$updated_at)
       ON CONFLICT(file_id) DO UPDATE SET decoded_through=excluded.decoded_through,seen_length=excluded.seen_length,lines=excluded.lines,
         entries=excluded.entries,first_at=excluded.first_at,last_at=excluded.last_at,context=excluded.context,updated_at=excluded.updated_at`,
    ),
    insert = db.query(
      `INSERT INTO transcript_entries(file_id,line,part,raw_offset,raw_length,at,kind,native_id,turn,tool_name,tool_call_id,is_error,model,input_tokens,output_tokens,text,meta)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
  const commit = () => save.run({ ...progress, context: JSON.stringify(context), updated_at: now });
  const add = (entry: DecodedEntry, part: number, offset: number, length: number) => {
    const at = entry.at ?? progress.last_at;
    let text = entry.text || null,
      meta = entry.meta;
    if (text && text.length > TRANSCRIPT_ENTRY_TEXT_MAX) {
      meta = { ...meta, truncated: text.length };
      text = text.slice(0, TRANSCRIPT_ENTRY_TEXT_MAX);
    }
    insert.run(
      job.file_id,
      progress.lines,
      part,
      offset,
      length,
      at,
      entry.kind,
      entry.native_id ?? null,
      entry.turn ?? null,
      entry.tool_name ?? null,
      entry.tool_call_id ?? null,
      entry.is_error == null ? null : Number(entry.is_error),
      entry.model ?? null,
      entry.input_tokens ?? null,
      entry.output_tokens ?? null,
      text,
      meta ? JSON.stringify(meta) : null,
    );
    progress.entries++;
    progress.first_at ??= at;
    progress.last_at = at;
  };
  const finish = (): DecodeResult => ({
    file_id: job.file_id,
    added: progress.entries - before,
    title: typeof context.title === "string" ? context.title : ((context.prompt as string) ?? null),
    cwd: typeof context.cwd === "string" ? context.cwd : null,
  });
  if (!decoder) {
    progress.seen_length = job.length;
    commit();
    return finish();
  }
  if (progress.seen_length === job.length) return finish();
  const fd = openSync(job.location, "r");
  try {
    const end = Math.min(job.length, fstatSync(fd).size);
    if (decoder.form === "text") {
      db.transaction(() => {
        if (progress.seen_length >= TRANSCRIPT_ENTRY_TEXT_MAX)
          db.query("UPDATE transcript_entries SET raw_length=? WHERE file_id=?").run(
            end,
            job.file_id,
          );
        else {
          db.query("DELETE FROM transcript_entries WHERE file_id=?").run(job.file_id);
          const bytes = readAt(fd, 0, Math.min(end, TRANSCRIPT_ENTRY_TEXT_MAX)),
            binary = bytes.subarray(0, binaryProbeBytes).includes(0);
          progress.entries = progress.lines = 0;
          progress.last_at = progress.first_at = null;
          add(
            {
              kind: "tool_result",
              at: new Date(job.source_mtime ?? now).toISOString(),
              text: binary ? null : bytes.toString("utf8").replace(/�+$/, ""),
              meta: {
                file: job.path.split("/").pop(),
                ...(binary ? { binary: true } : {}),
                ...(end > bytes.length ? { truncated: end } : {}),
              },
            },
            0,
            0,
            end,
          );
        }
        progress.decoded_through = progress.seen_length = end;
        commit();
      }).immediate();
      return finish();
    }
    let want = sliceBytes;
    while (progress.decoded_through < end) {
      const start = progress.decoded_through,
        buffer = readAt(fd, start, Math.min(want, end - start)),
        last = buffer.lastIndexOf(10);
      if (last < 0) {
        if (start + buffer.length >= end) break;
        if (want < lineMaxBytes) {
          want *= 2;
          continue;
        }
        let scan = start + buffer.length,
          newline = -1;
        while (newline < 0 && scan < end) {
          const piece = readAt(fd, scan, Math.min(sliceBytes, end - scan)),
            found = piece.indexOf(10);
          if (found >= 0) newline = scan + found;
          else scan += piece.length;
        }
        if (newline < 0) break;
        db.transaction(() => {
          add({ kind: "other", meta: { oversize: true } }, 0, start, newline - start);
          progress.lines++;
          progress.decoded_through = newline + 1;
          commit();
        }).immediate();
        want = sliceBytes;
        continue;
      }
      db.transaction(() => {
        let from = 0;
        while (from <= last) {
          const to = buffer.indexOf(10, from),
            length = to - from;
          if (length > 0) {
            const opaque = decoder.opaque?.(
              buffer.toString("latin1", from, Math.min(to, from + opaqueHeadBytes)),
            );
            let entries: DecodedEntry[];
            if (opaque) entries = [{ kind: "other", meta: { type: opaque } }];
            else
              try {
                const record = JSON.parse(buffer.toString("utf8", from, to));
                entries =
                  record && typeof record === "object" && !Array.isArray(record)
                    ? decoder.decode(record, context)
                    : [{ kind: "other", meta: { invalid: true } }];
              } catch {
                entries = [{ kind: "other", meta: { invalid: true } }];
              }
            for (const [part, entry] of entries.entries()) add(entry, part, start + from, length);
          }
          progress.lines++;
          from = to + 1;
        }
        progress.decoded_through = start + last + 1;
        commit();
      }).immediate();
      want = sliceBytes;
    }
    progress.seen_length = job.length;
    commit();
    return finish();
  } finally {
    closeSync(fd);
  }
}
