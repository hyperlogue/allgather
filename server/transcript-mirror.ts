import { createHash } from "node:crypto";
import { constants, statSync } from "node:fs";
import { type FileHandle, mkdir, open, rename, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppError } from "../shared/contracts.ts";
import {
  TRANSCRIPT_HEAD_BYTES,
  TRANSCRIPT_STATE_MAX_BYTES,
  type TranscriptFileIdentity,
  type TranscriptFileKind,
  transcriptFile,
} from "../shared/transcript-files.ts";
import { uid, type Workspace } from "./workspace.ts";

interface FileRow {
  id: string;
  machine_id: string;
  harness: string;
  path: string;
  generation: number;
  session_id: string | null;
  native_session_id: string;
  kind: TranscriptFileKind;
  length: number;
  sha256: string | null;
  content_sha256: string | null;
  content_length: number;
  source_mtime: number | null;
  received_at: string;
  deleted_at: string | null;
}
export interface TranscriptUpload {
  machineId: string;
  harness: string;
  path: string;
  generation: number;
  offset: number | null;
  bytes: Uint8Array;
  sourceMtime: number | null;
  cwd: string | null;
}
export interface TranscriptReceipt {
  generation: number;
  offset: number;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function readExact(handle: FileHandle, position: number, length: number) {
  const block = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(block, done, length - done, position + done);
    if (!bytesRead) throw new Error("Stored transcript is truncated");
    done += bytesRead;
  }
  return block;
}
async function writeAll(handle: FileHandle, bytes: Uint8Array, position: number) {
  let done = 0;
  while (done < bytes.length)
    done += (await handle.write(bytes, done, bytes.length - done, position + done)).bytesWritten;
}

export class TranscriptMirror {
  reserveBytes = 2 * 1024 * 1024 * 1024;
  private tails = new Map<string, Promise<void>>();
  constructor(
    private w: Workspace,
    readonly root: string,
  ) {}
  status(machineId: string, harness: string, sessions: string[]) {
    const rows = this.w.all<FileRow>(
      "SELECT f.* FROM transcript_files f WHERE f.machine_id=? AND f.harness=? AND f.native_session_id IN (SELECT value FROM json_each(?)) AND f.generation=(SELECT MAX(g.generation) FROM transcript_files g WHERE g.machine_id=f.machine_id AND g.harness=f.harness AND g.path=f.path) ORDER BY f.path",
      machineId,
      harness,
      JSON.stringify(sessions),
    );
    return {
      sessions: sessions.map((session) => ({
        session,
        files: rows
          .filter((row) => row.native_session_id === session)
          .map((row) => ({
            path: row.path,
            kind: row.kind,
            generation: row.generation,
            length: row.length,
            sha256: row.sha256,
            content_sha256: row.content_sha256,
            content_length: row.content_length,
            source_mtime: row.source_mtime,
            received_at: row.received_at,
            deleted: !!row.deleted_at,
          })),
      })),
    };
  }
  upload(u: TranscriptUpload): Promise<TranscriptReceipt> {
    const identity = transcriptFile(u.harness, u.path);
    if (!identity || !/^[A-Za-z0-9_-]{1,160}$/.test(u.machineId))
      throw new AppError(
        "invalid_transcript_path",
        "This path is not a session file of the harness",
      );
    if ((identity.kind === "state") !== (u.offset === null))
      throw new AppError(
        "invalid_transcript_upload",
        identity.kind === "state"
          ? "State files are replaced whole"
          : "Logs are uploaded by offset",
      );
    return this.exclusive(`${u.machineId}\0${u.harness}\0${u.path}`, async () => {
      const current = this.latest(u.machineId, u.harness, u.path);
      if (current?.deleted_at)
        throw new AppError("transcript_deleted", "This transcript was deleted by the owner", 410);
      return identity.kind === "state"
        ? this.replace(u, identity, current)
        : this.append(u, identity, current);
    });
  }
  async cleanDeletedFiles() {
    const rows = this.w.all<FileRow>(
      "SELECT * FROM transcript_files WHERE cleanup_pending=1 AND deleted_at IS NOT NULL",
    );
    if (!rows.length) return;
    this.w.transcriptIndex?.forget(rows.map((row) => row.id));
    for (const row of rows) {
      await this.exclusive(`${row.machine_id}\0${row.harness}\0${row.path}`, async () => {
        await rm(this.locate(row), { force: true });
        this.w.run("UPDATE transcript_files SET cleanup_pending=0,length=0 WHERE id=?", row.id);
      });
    }
  }
  start() {
    void this.cleanDeletedFiles().catch((error) =>
      console.error("Transcript cleanup failed", error),
    );
    for (const row of this.w.all<FileRow>(
      "SELECT * FROM transcript_files WHERE deleted_at IS NULL AND length>0",
    )) {
      const size = statSync(this.locate(row), { throwIfNoEntry: false })?.size ?? 0;
      if (size < row.length)
        this.w.run(
          "UPDATE transcript_files SET length=?,sha256=NULL,content_sha256=NULL,content_length=0 WHERE id=?",
          size,
          row.id,
        );
    }
  }
  preview(session: string) {
    return this.w.one<{
      mirrored_files: number;
      mirrored_bytes: number;
      through_mirror_created_at: string | null;
    }>(
      `SELECT COUNT(*) mirrored_files,COALESCE(SUM(length),0) mirrored_bytes,MAX(created_at) through_mirror_created_at
       FROM transcript_files WHERE deleted_at IS NULL AND session_id IN (SELECT member_id FROM session_members WHERE session_id=?)`,
      session,
    )!;
  }
  async erase(session: string, through: string) {
    const paths = new Map<string, FileRow[]>();
    for (const row of this.w.all<FileRow>(
      "SELECT * FROM transcript_files WHERE deleted_at IS NULL AND created_at<=? AND session_id IN (SELECT member_id FROM session_members WHERE session_id=?)",
      through,
      session,
    )) {
      const key = `${row.machine_id}\0${row.harness}\0${row.path}`;
      paths.set(key, [...(paths.get(key) ?? []), row]);
    }
    let files = 0;
    for (const [key, rows] of paths)
      await this.exclusive(key, async () => {
        for (const row of rows) await rm(this.locate(row), { force: true });
        this.w.run(
          "UPDATE transcript_files SET deleted_at=?,sha256=NULL,content_sha256=NULL,content_length=0 WHERE id IN (SELECT value FROM json_each(?))",
          this.w.now(),
          JSON.stringify(rows.map((row) => row.id)),
        );
        this.w.transcriptIndex?.forget(rows.map((row) => row.id));
        files += rows.length;
      });
    return files;
  }
  hashed(result: { file_id: string; length: number; sha256: string }) {
    this.w.run(
      "UPDATE transcript_files SET content_sha256=?,content_length=? WHERE id=? AND deleted_at IS NULL AND length>=?",
      result.sha256,
      result.length,
      result.file_id,
      result.length,
    );
  }
  locate(row: Pick<FileRow, "machine_id" | "harness" | "path" | "generation">) {
    const latest = this.latest(row.machine_id, row.harness, row.path);
    return latest && latest.generation !== row.generation
      ? this.replaced(row.machine_id, row.harness, row.generation, row.path)
      : this.current(row.machine_id, row.harness, row.path);
  }
  private current(machineId: string, harness: string, path: string) {
    return join(this.root, machineId, harness, path);
  }
  private replaced(machineId: string, harness: string, generation: number, path: string) {
    return join(this.root, machineId, harness, ".replaced", String(generation), path);
  }
  private latest(machineId: string, harness: string, path: string) {
    return this.w.one<FileRow>(
      "SELECT * FROM transcript_files WHERE machine_id=? AND harness=? AND path=? ORDER BY generation DESC LIMIT 1",
      machineId,
      harness,
      path,
    );
  }
  private exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
  private register(u: TranscriptUpload, identity: TranscriptFileIdentity, generation: number) {
    const session = this.w.sessions.native(u.machineId, u.harness, identity.session),
      id = uid("transcript-file"),
      now = this.w.now();
    this.w.run(
      "INSERT INTO transcript_files(id,machine_id,harness,path,generation,session_id,native_session_id,kind,length,cwd,created_at,received_at) VALUES(?,?,?,?,?,?,?,?,0,?,?,?)",
      id,
      u.machineId,
      u.harness,
      u.path,
      generation,
      session,
      identity.session,
      identity.kind,
      u.cwd,
      now,
      now,
    );
    return this.w.one<FileRow>("SELECT * FROM transcript_files WHERE id=?", id)!;
  }
  private record(row: FileRow, length: number, hash: string | null, u: TranscriptUpload) {
    this.w.run(
      "UPDATE transcript_files SET length=?,sha256=?,source_mtime=COALESCE(?,source_mtime),cwd=COALESCE(cwd,?),received_at=? WHERE id=?",
      length,
      hash,
      u.sourceMtime,
      u.cwd,
      this.w.now(),
      row.id,
    );
    this.w.transcriptIndex?.changed(row.id);
    return { generation: row.generation, offset: length };
  }
  private async reserve(bytes: number) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const fs = await statfs(this.root);
    if (fs.bavail * fs.bsize - bytes < this.reserveBytes)
      throw new AppError("storage_low", "Transcript storage is low on free space", 507);
  }
  private async append(
    u: TranscriptUpload,
    identity: TranscriptFileIdentity,
    current: FileRow | null,
  ): Promise<TranscriptReceipt> {
    const offset = u.offset!;
    if (current && u.generation < current.generation)
      throw new AppError("transcript_generation", "A newer copy of this file is stored", 409, {
        generation: current.generation,
        offset: current.length,
      });
    let row = current;
    const path = this.current(u.machineId, u.harness, u.path);
    if (!row || u.generation > row.generation) {
      if (offset !== 0)
        throw new AppError("transcript_offset", "A new copy starts at offset 0", 409, {
          generation: u.generation,
          offset: 0,
        });
      await this.reserve(u.bytes.length);
      if (row) {
        const kept = this.replaced(u.machineId, u.harness, row.generation, u.path);
        await mkdir(dirname(kept), { recursive: true, mode: 0o700 });
        await rename(path, kept).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      row = this.register(u, identity, u.generation);
    } else await this.reserve(u.bytes.length);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(path, constants.O_RDWR | constants.O_CREAT, 0o600);
    try {
      const size = (await handle.stat()).size;
      if (offset > size)
        throw new AppError("transcript_offset", "Resume from the stored length", 409, {
          generation: row.generation,
          offset: size,
        });
      const overlap = Math.min(size - offset, u.bytes.length);
      if (
        overlap &&
        !(await readExact(handle, offset, overlap)).equals(u.bytes.subarray(0, overlap))
      )
        throw new AppError(
          "transcript_conflict",
          "Uploaded bytes differ from the stored copy; start a new generation",
          409,
          { generation: row.generation, offset: size },
        );
      const fresh = u.bytes.subarray(overlap);
      if (fresh.length) {
        await writeAll(handle, fresh, size);
        await handle.sync();
      }
      const length = size + fresh.length;
      const head =
        row.sha256 && row.length >= TRANSCRIPT_HEAD_BYTES
          ? row.sha256
          : length
            ? sha256(await readExact(handle, 0, Math.min(length, TRANSCRIPT_HEAD_BYTES)))
            : null;
      return this.record(row, length, head, u);
    } finally {
      await handle.close();
    }
  }
  private async replace(
    u: TranscriptUpload,
    identity: TranscriptFileIdentity,
    current: FileRow | null,
  ): Promise<TranscriptReceipt> {
    if (u.bytes.length > TRANSCRIPT_STATE_MAX_BYTES)
      throw new AppError("too_large", "State files are limited to 1 MiB", 413);
    await this.reserve(u.bytes.length);
    const path = this.current(u.machineId, u.harness, u.path),
      staged = `${path}.${uid("upload")}`;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await open(
      staged,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await writeAll(handle, u.bytes, 0);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, path);
    const row = current ?? this.register(u, identity, 0),
      hash = sha256(u.bytes);
    const receipt = this.record(row, u.bytes.length, hash, u);
    this.hashed({ file_id: row.id, length: u.bytes.length, sha256: hash });
    return receipt;
  }
}
