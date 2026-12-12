import type { Database } from "bun:sqlite";
import { sessionTopic, transcriptTopic } from "./change-topics.ts";
import { type DecodeResult, type DecodeState, openTranscriptIndex } from "./transcript-decode.ts";
import { transcriptDecoder } from "./transcript-decoders.ts";
import type { IndexRequest } from "./transcript-index-worker.ts";
import type { Workspace } from "./workspace.ts";

const quietMilliseconds = 1000;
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

function workerSpecifier(): string | URL {
  const path = import.meta.path;
  if (path.includes("$bunfs") || path.includes("~BUN"))
    return "./server/transcript-index-worker.ts";
  return new URL("./transcript-index-worker.ts", import.meta.url);
}

export class TranscriptIndex {
  private reader: Database | null = null;
  private worker: Worker | null = null;
  private quiet = new Map<string, ReturnType<typeof setTimeout>>();
  private queue = new Set<string>();
  private forgetting: string[] = [];
  private running: { id: number; file: IndexedFile | null } | null = null;
  private settled: (() => void)[] = [];
  private sequence = 0;
  private started = false;
  constructor(
    private w: Workspace,
    readonly path: string,
  ) {}
  get db() {
    if (!this.reader) {
      this.reader = openTranscriptIndex(this.path);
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
    return new Promise<void>((resolve) => {
      this.settled.push(resolve);
      this.pump();
    });
  }
  stop() {
    this.started = false;
    for (const timer of this.quiet.values()) clearTimeout(timer);
    this.quiet.clear();
    this.queue.clear();
    this.forgetting = [];
    this.running = null;
    this.worker?.terminate();
    this.worker = null;
    this.reader?.close();
    this.reader = null;
    for (const done of this.settled.splice(0)) done();
  }
  private pump() {
    if (this.running) return;
    const forgotten = this.forgetting.splice(0, 500);
    if (forgotten.length) return this.post({ forget: forgotten }, null);
    const [fileId] = this.queue;
    if (fileId === undefined) {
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
    work: { decode: Extract<IndexRequest, { decode: unknown }>["decode"] } | { forget: string[] },
    file: IndexedFile | null,
  ) {
    const id = ++this.sequence;
    this.running = { id, file };
    try {
      this.worker ??= this.spawn();
      this.worker.postMessage({ id, index: this.path, ...work } satisfies IndexRequest);
    } catch (error) {
      this.failed(error);
    }
  }
  private spawn() {
    const worker = new Worker(workerSpecifier()) as Worker & { unref(): void };
    worker.addEventListener("message", (event) => {
      const reply = (event as MessageEvent).data as {
          id: number;
          result?: DecodeResult;
          error?: string;
        },
        running = this.running;
      if (running?.id !== reply.id) return;
      this.running = null;
      if (reply.error) console.error(`Transcript decode failed: ${reply.error}`);
      else if (reply.result && running.file) this.decoded(running.file, reply.result);
      this.pump();
    });
    worker.addEventListener("error", (event) => {
      if (this.worker !== worker) return;
      this.worker = null;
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
    queueMicrotask(() => this.pump());
  }
  private decoded(file: IndexedFile, result: DecodeResult) {
    try {
      this.w.sessions.describe(file.session_id, file.machine_id, {
        label: result.title,
        cwd: file.cwd ?? result.cwd,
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
