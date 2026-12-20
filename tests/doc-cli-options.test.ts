import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../cli/args.ts";
import { readAttachmentFiles, saveAttachment } from "../cli/doc-images.ts";
import { type DocFlags, docTarget, metadata, validateDocOptions } from "../cli/doc-options.ts";
import { redIcon } from "./fixtures/project-icons.ts";

test("doc flags retain repeated images and metadata and reject incompatible targets", () => {
  const { flags } = parse(["doc", "thread-add", "id", "--attach", "a.png", "--attach", "b.jpg"]);
  expect(flags.attach).toEqual(["a.png", "b.jpg"]);
  expect(metadata(parse(["doc", "list", "--meta", "a=b=c", "--meta", "x=y"]).flags)).toEqual({
    a: "b=c",
    x: "y",
  });
  expect(parse(["doc", "search", "text", "--attention"]).flags.attention).toBe(true);
  const reply = parse(["doc", "comment", "thread", "--resolve", "--body", "Updated the title."]);
  expect(reply.flags.resolve).toBe(true);
  validateDocOptions("comment", reply.positional, reply.flags);
  expect(() =>
    validateDocOptions("thread-edit", ["doc", "thread-edit", "thread"], reply.flags),
  ).toThrow("Unsupported --resolve");
  expect(parse(["doc", "create", "--kind", "diff"]).flags.kind).toBe("diff");
  expect(() => parse(["doc", "list", "--kind", "page", "--kind", "html"])).toThrow(
    "--kind is repeatable only for transcripts",
  );
  expect(
    parse(["transcript", "search", "text", "--kind", "message", "--kind", "tool_call"]).flags.kind,
  ).toEqual(["message", "tool_call"]);
  expect(parse(["session", "transcript", "entries", "s", "--kind", "message"]).flags.kind).toEqual([
    "message",
  ]);
  const invalid: DocFlags[] = [
    { file: "a", version: "1", view: "source", line: "0", quote: "a" },
    { file: "a", version: "1", view: "source", line: "2-1", quote: "a" },
    { file: "a", version: "1", view: "source", side: "old" },
    { file: "a", version: "1", view: "rendered", route: "#a" },
    { target: "{}", file: "a" },
  ];
  for (const f of invalid) expect(() => docTarget(f)).toThrow();
  expect(
    docTarget({ file: "a", version: "2", view: "diff", line: "1-3", side: "old" }, true),
  ).toEqual({ kind: "diff", versionSeq: 2, path: "a", locator: { start: 1, end: 3, side: "old" } });
  expect(() =>
    docTarget({ file: "a", version: "2", view: "source", quote: "changed" }, true),
  ).toThrow();
  expect(() => validateDocOptions("list", ["doc", "list"], { attention: true })).toThrow(
    "Unsupported",
  );
  expect(() =>
    validateDocOptions("comment-edit", ["doc", "comment-edit", "c"], {
      attach: ["a"],
      "clear-attachments": true,
    }),
  ).toThrow();
});

test("image preparation rejects symlinks and excessive attachments and saving cannot clobber", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-cli-images-"));
  try {
    const bytes = Buffer.from(redIcon, "base64");
    writeFileSync(join(root, "image.png"), bytes);
    symlinkSync(join(root, "image.png"), join(root, "link.png"));
    expect(await readAttachmentFiles(["image.png"], root)).toEqual([
      { mediaType: "image/png", base64: redIcon },
    ]);
    await expect(readAttachmentFiles(["link.png"], root)).rejects.toThrow("regular PNG/JPEG");
    await expect(readAttachmentFiles(Array(5).fill("image.png"), root)).rejects.toThrow(
      "four images",
    );
    await expect(saveAttachment(join(root, "image.png"), new Uint8Array([1]))).rejects.toThrow(
      "already exists",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
