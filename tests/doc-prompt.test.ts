import { expect, test } from "bun:test";
import type { DocAttachment } from "../shared/attachments.ts";
import { buildDocPrompt, docNudgeText } from "../shared/doc-prompt.ts";
import { type DocDetail, type DocThread, docReferenceContext } from "../shared/docs.ts";

const time = "2026-09-01T00:00:00.000Z";
const human = { role: "human" as const, sessionId: null };
const detail = {
  id: "doc_example",
  kind: "files",
  state: "active",
  title: "Published design",
  versions: [{ seq: 2 }],
  threads: [],
  events: [],
} as unknown as DocDetail;
const target = {
  kind: "rendered" as const,
  versionSeq: 2,
  path: "index.md",
  locator: {
    selector: "h1",
    quote: "Original title",
    route: "#overview",
    viewport: { width: 1000, height: 800 },
  },
};
function thread(): DocThread {
  return {
    id: "thread_example",
    docId: detail.id,
    status: "open",
    target,
    createdAt: time,
    updatedAt: time,
    statusUnsent: false,
    claim: null,
    comments: [
      {
        id: "thread_example",
        threadId: "thread_example",
        docId: detail.id,
        createdAt: time,
        context: docReferenceContext(target),
        target: null,
        author: human,
        body: "Please change the title",
        sentAt: null,
        legacy: null,
      },
    ],
  } as unknown as DocThread;
}
const image = (id: string): DocAttachment =>
  ({
    id,
    docId: detail.id,
    hash: "0".repeat(64),
    mediaType: "image/png",
    byteLength: 100,
    width: 10,
    height: 10,
  }) as DocAttachment;

test("fetched comments name each image once and list the download command once", () => {
  const item = thread();
  item.comments[0]!.attachments = [image("first"), image("second")];
  item.comments.push({
    ...item.comments[0]!,
    id: "comment_images",
    body: "Try [image1]",
    attachments: [image("comment_image")],
  });
  const prompt = buildDocPrompt(detail, [item]);
  expect(prompt.split("\n")[0]).toBe(
    "Doc doc_example — Published design (files, active, latest v2) · 1 thread",
  );
  expect(prompt).toContain("[image1] image first · png 10×10");
  expect(prompt).toContain("[image2] image second · png 10×10");
  expect(prompt).toContain("[image1] image comment_image");
  expect(prompt).not.toContain("bytes");
  expect(prompt.match(/allgather doc image/g)).toHaveLength(1);
  expect(prompt).toContain(
    'Locator: {"selector":"h1","quote":"Original title","route":"#overview"}',
  );
  expect(prompt).not.toContain("Original target");
  expect(prompt).not.toContain("Anchor revision:");
});

test("follow-ups mention a viewing context only when it differs from the thread location", () => {
  const item = thread();
  item.comments[0]!.sentAt = time;
  item.anchor = {
    revision: 2,
    target: { kind: "source", versionSeq: 3, path: "index.md", locator: null },
  } as DocThread["anchor"];
  item.comments.push({
    ...item.comments[0]!,
    id: "comment_new",
    body: "New owner response",
    context: { versionSeq: 3, representation: "source" },
    sentAt: null,
  });
  const prompt = buildDocPrompt(detail, [item], true);
  expect(prompt).toContain("(follow-up)");
  expect(prompt).toContain("Moved to (anchor revision 2): Version 3 · source · index.md");
  expect(prompt).not.toContain("Viewing:");
  expect(prompt).toContain(`Earlier messages: allgather doc show ${detail.id}`);
  item.comments[1]!.context = { versionSeq: 1, representation: "rendered" };
  expect(buildDocPrompt(detail, [item], true)).toContain("Viewing: Version 1 · rendered");
});

test("trash nudges report the trashed version", () => {
  expect(
    docNudgeText({
      id: "nudge_example",
      docId: detail.id,
      title: null,
      event: "trashed",
      versionSeq: 4,
      lifecycleEventId: "event_example",
      comment: null,
    }).split("\n")[0],
  ).toBe(`[allgather] ${detail.id} — trashed at v4`);
});
