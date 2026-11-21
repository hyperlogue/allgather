import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, open, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactResourceResponse } from "../server/artifact-resources.ts";
import type { ArtifactStore } from "../server/artifact-store.ts";
import { BlobStore } from "../server/blobs.ts";

let root: string;
let store: BlobStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "allgather-ranges-"));
  store = new BlobStore(root);
});
afterEach(() => rm(root, { recursive: true, force: true }));

test("range streams verify the blocks they serve, including after a seek or mutation", async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
  const blob = await store.put(bytes);
  const path = join(root, blob.hash.slice(0, 2), blob.hash.slice(2));
  const range = (start: number, end: number) =>
    store.readRange(blob.hash, bytes.length, start, end);

  const reader = (await range(123, bytes.length - 1)).getReader();
  const first = (await reader.read()).value!;
  expect(first.length).toBeLessThan(bytes.length / 2);
  expect(Buffer.from(first)).toEqual(bytes.subarray(123, 123 + first.length));
  await reader.cancel();

  const writer = await open(path, "r+");
  try {
    await writer.write(Buffer.from([0]), 0, 1, 0);
  } finally {
    await writer.close();
  }
  expect(await new Response(await range(bytes.length - 5, bytes.length - 1)).text()).toBe("ZZZZZ");
  await expect(new Response(await range(0, 7)).arrayBuffer()).rejects.toThrow("digest");
  const cold = new BlobStore(root);
  await expect(cold.readRange(blob.hash, bytes.length, 0, 7)).rejects.toThrow("digest");
  await writeFile(path, bytes);
  expect(await new Response(await cold.readRange(blob.hash, bytes.length, 0, 7)).text()).toBe(
    "ZZZZZZZZ",
  );
  await expect(cold.readRange(blob.hash, bytes.length, 8, 7)).rejects.toThrow("Invalid blob range");
  await unlink(path);
  const outside = join(root, "outside");
  await writeFile(outside, bytes);
  await symlink(outside, path);
  await expect(range(0, 7)).rejects.toThrow();
});

test("resource responses serve partial content from verified block streams", async () => {
  const bytes = Buffer.from("0123456789".repeat(100_000));
  const blob = await store.put(bytes);
  const artifacts = {
    resource: () => ({
      hash: blob.hash,
      byteLength: blob.byteLength,
      mediaType: "application/octet-stream",
      read: () => store.read(blob.hash),
      readRange: (start: number, end: number) =>
        store.readRange(blob.hash, blob.byteLength, start, end),
    }),
  } as unknown as ArtifactStore;
  const request = (headers: Record<string, string>) =>
    artifactResourceResponse(
      artifacts,
      new Request("http://local/resource", { headers }),
      "artifact_ranges",
      1,
      "data.bin",
    );

  const partial = await request({ range: "bytes=999990-" });
  expect(partial.status).toBe(206);
  expect(partial.headers.get("content-range")).toBe(`bytes 999990-999999/${bytes.length}`);
  expect(await partial.text()).toBe("0123456789");
  const middle = await request({ range: "bytes=262140-262150" });
  expect(await middle.text()).toBe(bytes.subarray(262140, 262151).toString());
  const whole = await request({});
  expect(whole.status).toBe(200);
  expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);
  expect((await request({ range: "bytes=2000000-" })).status).toBe(416);
});
