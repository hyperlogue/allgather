import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageLargeFiles } from "../cli/doc-upload.ts";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { type Operation, operations, type Principal } from "../shared/contracts.ts";
import { UPLOAD_LIMITS } from "../shared/doc-limits.ts";
import type { Doc, DocFile, DocUpload, DocVersion } from "../shared/docs.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const MiB = 1024 * 1024;

async function withWorkspace(
  run: (context: {
    w: Workspace;
    root: string;
    doc: Doc;
    advance: (iso: string) => void;
    call: <T>(name: Operation, input: Record<string, unknown>) => Promise<T>;
    upload: (bytes: Buffer | string) => Promise<DocUpload>;
    publish: (seq: number, files: unknown[], key?: string) => Promise<DocVersion>;
    blobFiles: () => string[];
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "allgather-uploads-")),
    db = openDatabase(":memory:");
  let now = new Date("2026-01-01T00:00:00Z");
  const w = new Workspace(db, () => now, undefined, { dataDir: root });
  const call = async <T>(name: Operation, input: Record<string, unknown>) =>
    (await withFixturePublisher(
      w,
      name,
      {
        ...(operations[name].write && name !== "docs_upload"
          ? { operation_key: randomUUID() }
          : {}),
        ...input,
      },
      owner,
    )) as T;
  try {
    const doc = await call<Doc>("docs_create", { kind: "files" });
    await run({
      w,
      root,
      doc,
      advance: (iso) => {
        now = new Date(iso);
      },
      call,
      upload: (bytes) =>
        call<DocUpload>("docs_upload", {
          doc_id: doc.id,
          data: Buffer.from(bytes).toString("base64"),
        }),
      publish: (seq, files, key) =>
        call<DocVersion>("docs_publish", {
          doc_id: doc.id,
          expected_seq: seq,
          content: { kind: "files", files },
          ...(key ? { operation_key: key } : {}),
        }),
      blobFiles: () =>
        readdirSync(join(root, "blobs"), { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .sort(),
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const filled = (size: number, seed: string) => Buffer.alloc(size, seed);

test("staged parts assemble into published files that match inline bytes", () =>
  withWorkspace(async ({ w, doc, upload, publish }) => {
    const pieces = [`# Title\n\n${"x".repeat(MiB)}`, "y".repeat(MiB), "\ntext\n"];
    const parts = [];
    for (const piece of pieces) parts.push((await upload(piece)).hash);
    const single = await upload("standalone");
    const version = await publish(0, [
      { path: "doc.md", mediaType: "text/markdown", parts },
      { path: "one.txt", mediaType: "text/plain", parts: [single.hash] },
      {
        path: "inline.md",
        mediaType: "text/markdown",
        base64: Buffer.from(pieces.join("")).toString("base64"),
      },
    ]);
    const store = w.docs!.store;
    expect((await store.readFile(doc.id, version.seq, "doc.md")).toString()).toBe(pieces.join(""));
    expect((await store.readFile(doc.id, version.seq, "doc.md", true)).toString()).toContain(
      "Title",
    );
    expect((await store.readFile(doc.id, version.seq, "one.txt")).toString()).toBe("standalone");
    const files = store.files(doc.id, version.seq);
    const hash = (path: string) => files.find((file) => file.path === path)?.hash;
    expect(hash("doc.md")).toBeString();
    expect(hash("doc.md")).toBe(hash("inline.md"));
    expect(w.all("SELECT * FROM audit_operations WHERE operation = 'docs_upload'")).toEqual([]);
  }));

test("publication rejects repeated parts, undersized parts and stale requests before writing", () =>
  withWorkspace(async ({ upload, publish, blobFiles }) => {
    const big = await upload(filled(MiB, "a"));
    const small = await upload("tail");
    const tiny = await upload("tiny");
    const file = (parts: string[]) => ({
      path: "f.bin",
      mediaType: "application/octet-stream",
      parts,
    });
    const before = blobFiles();
    await expect(publish(0, [file([big.hash, big.hash])])).rejects.toMatchObject({
      message: expect.stringContaining("same part twice"),
    });
    await expect(publish(0, [file([tiny.hash, small.hash])])).rejects.toMatchObject({
      message: expect.stringContaining("at least"),
    });
    await expect(publish(5, [file([big.hash, small.hash])])).rejects.toMatchObject({
      code: "doc_conflict",
    });
    expect(blobFiles()).toEqual(before);
    const key = randomUUID();
    const version = await publish(0, [file([big.hash, small.hash])], key);
    const assembled = blobFiles();
    expect((await publish(0, [file([big.hash, small.hash])], key)).seq).toBe(version.seq);
    await expect(publish(0, [file([big.hash, tiny.hash])], key)).rejects.toMatchObject({
      code: "doc_conflict",
    });
    expect(blobFiles()).toEqual(assembled);
  }));

test("staged uploads respect client quotas and the storage reserve", () =>
  withWorkspace(async ({ w, upload }) => {
    const store = w.docs!.store;
    store.uploadLimits = { ...UPLOAD_LIMITS, clientParts: 2 };
    await upload("one");
    await upload("two");
    await upload("one");
    await expect(upload("three")).rejects.toMatchObject({ code: "upload_quota" });
    store.uploadLimits = { ...UPLOAD_LIMITS, clientBytes: 10 };
    await expect(upload("eleven bytes")).rejects.toMatchObject({ code: "upload_quota" });
    store.uploadLimits = { ...UPLOAD_LIMITS, totalBytes: 10 };
    await expect(upload("eleven bytes")).rejects.toMatchObject({ code: "upload_quota" });
    store.uploadLimits = UPLOAD_LIMITS;
    w.blobs!.reserveBytes = Number.MAX_SAFE_INTEGER;
    await expect(upload("blocked")).rejects.toMatchObject({
      code: "insufficient_storage",
      status: 507,
    });
  }));

test("publishing releases parts that became files while they stay usable for the doc", () =>
  withWorkspace(async ({ w, doc, upload, publish }) => {
    const store = w.docs!.store;
    const staged = () =>
      w
        .all<{ blob_hash: string }>("SELECT blob_hash FROM doc_uploads ORDER BY blob_hash")
        .map((row) => row.blob_hash);
    store.uploadLimits = { ...UPLOAD_LIMITS, clientParts: 3 };
    const head = await upload(filled(MiB, "h"));
    const tail = await upload("tail");
    const one = await upload("one");
    await expect(upload("two")).rejects.toMatchObject({ code: "upload_quota" });
    const first = [
      { path: "big.bin", mediaType: "application/octet-stream", parts: [head.hash, tail.hash] },
      { path: "one.txt", mediaType: "text/plain", parts: [one.hash] },
    ];
    const key = randomUUID();
    expect((await publish(0, first, key)).seq).toBe(1);
    expect(staged()).toEqual([head.hash, tail.hash].sort());
    const two = await upload("two");
    await expect(upload("three")).rejects.toMatchObject({ code: "upload_quota" });
    const second = await publish(1, [
      { path: "one.txt", mediaType: "text/plain", parts: [one.hash] },
      { path: "two.txt", mediaType: "text/plain", parts: [two.hash] },
    ]);
    expect(second.seq).toBe(2);
    expect(staged()).toEqual([head.hash, tail.hash].sort());
    expect((await publish(0, first, key)).seq).toBe(1);
    await upload("one");
    expect((await publish(0, first, key)).seq).toBe(1);
    expect(staged()).toEqual([head.hash, tail.hash].sort());
    await w.docs!.collectBlobs();
    expect((await store.readFile(doc.id, 1, "one.txt")).toString()).toBe("one");
    expect((await store.readFile(doc.id, 2, "two.txt")).toString()).toBe("two");
  }));

test("a publication that fails to commit keeps its staged parts", () =>
  withWorkspace(async ({ w, upload, publish }) => {
    const store = w.docs!.store;
    const part = await upload("kept");
    const files = [{ path: "kept.txt", mediaType: "text/plain", parts: [part.hash] }];
    store.version = () => {
      throw new Error("commit failed");
    };
    await expect(publish(0, files)).rejects.toThrow("commit failed");
    delete (store as Partial<typeof store>).version;
    expect(w.all("SELECT blob_hash FROM doc_uploads")).toEqual([{ blob_hash: part.hash }]);
    expect(w.all("SELECT * FROM doc_versions")).toEqual([]);
    expect((await publish(0, files)).seq).toBe(1);
    expect(w.all("SELECT * FROM doc_uploads")).toEqual([]);
  }));

test("the sweep removes expired parts and blobs left by failed publications", () =>
  withWorkspace(async ({ w, root, upload, publish, advance }) => {
    const service = w.docs!;
    const kept = await upload(filled(MiB, "k"));
    const invalid = await upload(Buffer.from([0xff, 0xfe]));
    await expect(
      publish(0, [
        { path: "bad.md", mediaType: "text/markdown", parts: [kept.hash, invalid.hash] },
      ]),
    ).rejects.toMatchObject({ message: expect.stringContaining("UTF-8") });
    const location = (hash: string) => join(root, "blobs", hash.slice(0, 2), hash.slice(2));
    const leftovers = () =>
      readdirSync(join(root, "blobs"), { recursive: true }).filter(
        (path) =>
          /^[0-9a-f]{2}\/[0-9a-f]{62}$/.test(String(path)) &&
          ![kept.hash, invalid.hash].includes(String(path).replace("/", "")),
      );
    expect(leftovers()).toHaveLength(1);
    await service.sweepUploads();
    expect(leftovers()).toEqual([]);
    expect(existsSync(location(kept.hash))).toBe(true);
    expect(await service.sweepUploads()).toBe(0);
    advance("2026-01-02T00:00:01Z");
    await expect(
      publish(0, [{ path: "late.bin", mediaType: "application/octet-stream", parts: [kept.hash] }]),
    ).rejects.toMatchObject({ code: "doc_conflict" });
    await service.sweepUploads();
    expect(w.all("SELECT * FROM doc_uploads")).toEqual([]);
    expect(existsSync(location(kept.hash))).toBe(false);
  }));

test("version 65 staged parts already published in their doc are released on upgrade", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-upload-release-"));
  const path = join(root, "data.sqlite");
  let db = openDatabase(path);
  try {
    const w = new Workspace(db, undefined, undefined, { dataDir: root });
    const call = <T>(name: Operation, input: Record<string, unknown>) =>
      withFixturePublisher(
        w,
        name,
        { ...(name === "docs_upload" ? {} : { operation_key: randomUUID() }), ...input },
        owner,
      ) as Promise<T>;
    const upload = (docId: string, text: string) =>
      call<DocUpload>("docs_upload", { doc_id: docId, data: btoa(text) });
    const [doc, other] = [
      await call<Doc>("docs_create", { kind: "files" }),
      await call<Doc>("docs_create", { kind: "files" }),
    ];
    const markdown = Buffer.from("# Notes\n").toString("base64");
    await call("docs_publish", {
      doc_id: doc.id,
      expected_seq: 0,
      content: {
        kind: "files",
        files: [
          { path: "a.txt", mediaType: "text/plain", base64: btoa("published") },
          { path: "notes.md", mediaType: "text/markdown", base64: markdown },
        ],
      },
    });
    const [published, rendered] = ["a.txt", "notes.md"].map((name) =>
      w.docs!.store.file(doc.id, 1, name),
    ) as [DocFile, DocFile];
    const pending = await upload(doc.id, "pending");
    const elsewhere = await upload(other.id, "published");
    const insert = db.query("INSERT INTO doc_uploads VALUES (?, ?, ?, ?)");
    for (const [uploader, hash] of [
      ["fixture-publisher", published.hash],
      ["another-client", published.hash],
      ["fixture-publisher", rendered.renderedHash],
    ])
      insert.run(doc.id, uploader!, hash!, "2999-01-01T00:00:00.000Z");
    db.exec("PRAGMA user_version=65");
    db.close();

    db = openDatabase(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(readdirSync(root).some((name) => name.startsWith("data.sqlite.before-v65-"))).toBe(true);
    expect(
      db.query("SELECT doc_id, blob_hash FROM doc_uploads ORDER BY doc_id, blob_hash").all(),
    ).toEqual(
      [
        { doc_id: doc.id, blob_hash: pending.hash },
        { doc_id: other.id, blob_hash: elsewhere.hash },
      ].sort((a, b) => (a.doc_id < b.doc_id ? -1 : 1)),
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI stages the largest files until the inline request fits", async () => {
  const file = (path: string, size: number) => ({
    path,
    mediaType: "application/octet-stream",
    base64: Buffer.alloc(size, path).toString("base64"),
  });
  const uploads: string[] = [];
  const content = {
    kind: "files",
    files: [file("small", 10), file("large", 300), file("medium", 120)],
  };
  const staged = (await stageLargeFiles(
    content,
    async (data) => {
      uploads.push(data);
      return `hash-${uploads.length}`;
    },
    200,
  )) as { files: Record<string, unknown>[] };
  expect(staged.files).toEqual([
    content.files[0],
    { path: "large", mediaType: "application/octet-stream", parts: ["hash-1"] },
    content.files[2],
  ]);
  expect(Buffer.from(uploads[0]!, "base64").equals(Buffer.alloc(300, "large"))).toBe(true);
  expect(await stageLargeFiles({ kind: "diff", patch: "" }, async () => "x")).toEqual({
    kind: "diff",
    patch: "",
  });
});

test("the CLI splits repetitive files into distinct parts", async () => {
  const size = 2 * UPLOAD_LIMITS.partBytes + 5;
  const lengths: number[] = [];
  await stageLargeFiles(
    {
      kind: "files",
      files: [
        {
          path: "zeros",
          mediaType: "application/octet-stream",
          base64: Buffer.alloc(size).toString("base64"),
        },
      ],
    },
    async (data) => {
      lengths.push(Buffer.from(data, "base64").byteLength);
      return String(lengths.length);
    },
  );
  expect(new Set(lengths).size).toBe(lengths.length);
  expect(lengths.reduce((sum, length) => sum + length, 0)).toBe(size);
  expect(lengths.slice(0, -1).every((length) => length >= UPLOAD_LIMITS.minPartBytes)).toBe(true);
});
