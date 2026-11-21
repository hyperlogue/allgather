import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, mkdir, open, readdir, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface StoredBlob {
  hash: string;
  byteLength: number;
}

export function hashBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

const RANGE_BLOCK_BYTES = 256 * 1024;

async function readBlock(handle: FileHandle, position: number, length: number) {
  const block = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(block, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("Stored blob is truncated");
    offset += bytesRead;
  }
  return block;
}

// Block digests are trusted only after the whole file matches its content
// address, so a range read never serves bytes the store cannot authenticate.
async function indexBlocks(handle: FileHandle, size: number, hash: string) {
  const digest = createHash("sha256");
  const blocks: string[] = [];
  for (let position = 0; position < size; position += RANGE_BLOCK_BYTES) {
    const block = await readBlock(handle, position, Math.min(RANGE_BLOCK_BYTES, size - position));
    digest.update(block);
    blocks.push(hashBytes(block));
  }
  if (digest.digest("hex") !== hash) throw new Error("Stored blob does not match its digest");
  return blocks;
}

// Bytes become visible before their SQL reference commits. Installation is
// create-only and durable; an interrupted publication can leave an unreferenced
// blob, but can never replace bytes already referenced by a published version.
// The caller owns the private directory and coordinates any garbage collection
// with publications. There is deliberately no per-version deletion operation.
export class BlobLimitError extends Error {
  constructor() {
    super("Blob exceeds its size limit");
  }
}

export class BlobSpaceError extends Error {
  constructor() {
    super("Blob storage is low on free space");
  }
}

export class BlobStore {
  reserveBytes = 2 * 1024 * 1024 * 1024;
  private readonly rangeIndexes = new Map<string, Promise<string[]>>();
  private publications = 0;
  private publication = new AsyncLocalStorage<{ active: boolean }>();
  private cleaning: Promise<void> | null = null;
  private drained: (() => void) | null = null;
  constructor(private readonly root: string) {}

  // Hold this through the SQL commit, not just the byte writes: an installed
  // blob has no SQL reference yet while its publication is still preparing.
  async publishing<T>(work: () => Promise<T>): Promise<T> {
    // A nested attachment preparation already holds GC out. Waiting for a
    // collector that is itself waiting for this publication would deadlock.
    if (!this.publication.getStore()?.active) while (this.cleaning) await this.cleaning;
    const hold = { active: true };
    this.publications++;
    try {
      return await this.publication.run(hold, work);
    } finally {
      hold.active = false;
      if (--this.publications === 0) {
        this.drained?.();
        this.drained = null;
      }
    }
  }

  async collect(references: () => ReadonlySet<string>): Promise<number> {
    const previous = this.cleaning;
    let unlock!: () => void;
    const current = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.cleaning = current;
    let removed = 0;
    try {
      if (previous) await previous;
      if (this.publications)
        await new Promise<void>((resolve) => {
          this.drained = resolve;
        });
      // Take the mark set after earlier publications have committed, with new
      // publications held until cleanup finishes. Whole-artifact deletion may
      // make this set conservative, which is safe until the next collection.
      const live = references();
      const directories = await readdir(this.root, { withFileTypes: true }).catch((error) => {
        if (isFsError(error, "ENOENT")) return [];
        throw error;
      });
      for (const entry of directories) {
        if (entry.isDirectory() && entry.name === "staging") {
          for (const file of await readdir(join(this.root, entry.name)))
            if (/^\.upload-[0-9a-f-]{36}$/.test(file)) {
              await unlink(join(this.root, entry.name, file));
              removed++;
            }
          continue;
        }
        if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue;
        const directory = join(this.root, entry.name);
        let changed = false;
        for (const file of await readdir(directory, { withFileTypes: true })) {
          if (!file.isFile()) continue;
          const hash = entry.name + file.name;
          const temporary = /^\.upload-[0-9a-f-]{36}$/.test(file.name);
          if (!temporary && (!/^[0-9a-f]{64}$/.test(hash) || live.has(hash))) continue;
          await unlink(join(directory, file.name));
          removed++;
          changed = true;
        }
        if (changed) {
          const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        }
      }
      return removed;
    } finally {
      if (this.cleaning === current) this.cleaning = null;
      unlock();
    }
  }

  private location(hash: string): { directory: string; file: string } {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid blob hash");
    const directory = join(this.root, hash.slice(0, 2));
    return { directory, file: join(directory, hash.slice(2)) };
  }

  async put(input: Uint8Array | string): Promise<StoredBlob> {
    // Own the buffer across awaits: callers may reuse an upload buffer.
    const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
    return this.install(async (output) => {
      await output.writeFile(bytes);
      return { hash: hashBytes(bytes), byteLength: bytes.byteLength };
    });
  }

  async ensureSpace(bytes: number): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const fs = await statfs(this.root);
    if (fs.bavail * fs.bsize - bytes < this.reserveBytes) throw new BlobSpaceError();
  }

  async digest(hashes: string[]): Promise<StoredBlob> {
    const digest = createHash("sha256");
    let byteLength = 0;
    for (const hash of hashes)
      for await (const chunk of this.stream(hash)) {
        digest.update(chunk);
        byteLength += chunk.byteLength;
      }
    return { hash: digest.digest("hex"), byteLength };
  }

  async putStream(source: AsyncIterable<Uint8Array>, maxBytes: number): Promise<StoredBlob> {
    return this.install(async (output) => {
      const digest = createHash("sha256");
      let byteLength = 0;
      for await (const chunk of source) {
        byteLength += chunk.byteLength;
        if (byteLength > maxBytes) throw new BlobLimitError();
        digest.update(chunk);
        await output.write(chunk);
      }
      return { hash: digest.digest("hex"), byteLength };
    });
  }

  private async install(
    write: (output: Awaited<ReturnType<typeof open>>) => Promise<StoredBlob>,
  ): Promise<StoredBlob> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = join(this.root, "staging");
    await mkdir(staging, { mode: 0o700 }).catch((error: unknown) => {
      if (!isFsError(error, "EEXIST")) throw error;
    });
    const temporary = join(staging, `.upload-${randomUUID()}`);
    const output = await open(temporary, "wx", 0o600);
    try {
      const blob = await write(output);
      await output.sync();
      await output.close();
      const { directory, file } = this.location(blob.hash);
      await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
        if (!isFsError(error, "EEXIST")) throw error;
      });
      try {
        // Unlike rename, link cannot overwrite an existing blob.
        await link(temporary, file);
      } catch (error) {
        if (!isFsError(error, "EEXIST")) throw error;
        for await (const _ of this.stream(blob.hash));
      }
      // Persist the directory entry before SQL is allowed to refer to it.
      for (const path of [directory, this.root]) {
        const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      return blob;
    } finally {
      await output.close();
      await unlink(temporary);
    }
  }

  async *stream(hash: string): AsyncGenerator<Buffer> {
    const { file } = this.location(hash);
    // A store entry is always a regular file owned by this store. Never follow
    // an accidentally substituted symlink to content outside it.
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Blob is not a regular file");
      const digest = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        const bytes = Buffer.from(chunk);
        digest.update(bytes);
        yield bytes;
      }
      if (digest.digest("hex") !== hash) throw new Error("Stored blob does not match its digest");
    } finally {
      await handle.close();
    }
  }
  async readRange(
    hash: string,
    size: number,
    start: number,
    end: number,
  ): Promise<ReadableStream<Uint8Array>> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      end >= size
    )
      throw new Error("Invalid blob range");
    const { file } = this.location(hash);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== size)
        throw new Error("Stored blob has unexpected size or type");
      let index = this.rangeIndexes.get(hash);
      this.rangeIndexes.delete(hash);
      if (!index) {
        index = indexBlocks(handle, size, hash);
        if (this.rangeIndexes.size >= 64)
          this.rangeIndexes.delete(this.rangeIndexes.keys().next().value!);
      }
      this.rangeIndexes.set(hash, index);
      let blocks: string[];
      try {
        blocks = await index;
      } catch (error) {
        if (this.rangeIndexes.get(hash) === index) this.rangeIndexes.delete(hash);
        throw error;
      }
      let position = start;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await handle.close();
      };
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const i = Math.floor(position / RANGE_BLOCK_BYTES);
            const base = i * RANGE_BLOCK_BYTES;
            const block = await readBlock(handle, base, Math.min(RANGE_BLOCK_BYTES, size - base));
            if (hashBytes(block) !== blocks[i])
              throw new Error("Stored blob does not match its digest");
            const next = Math.min(base + block.length, end + 1);
            controller.enqueue(block.subarray(position - base, next - base));
            position = next;
            if (position > end) {
              await close();
              controller.close();
            }
          } catch (error) {
            await close();
            controller.error(error);
          }
        },
        cancel: close,
      });
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async read(hash: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.stream(hash)) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
}
