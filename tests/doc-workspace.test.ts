import { expect, mock, spyOn, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { DocApiError } from "../shared/doc-client.ts";
import type { DocDetail, DocFile } from "../shared/docs.ts";
import { loadDoc } from "../web/doc/api.ts";
import { draftImages } from "../web/doc/attachment-drafts.ts";
import { docApi } from "../web/doc/doc-api.ts";
import { refreshDoc, showEditedComment } from "../web/doc/doc-refresh.ts";
import { docFilesQuery, prefetchDocFiles } from "../web/doc/useDocContent.ts";

test("the workspace shares the Library manifest request only for the selected publication", async () => {
  const client = new QueryClient();
  const pending = Promise.withResolvers<DocFile[]>();
  const data = { files: mock(() => pending.promise) };
  try {
    const opening = prefetchDocFiles(client, data, "a", "files", 2, "");
    expect(data.files).toHaveBeenCalledWith("a", 2);
    const selected = client.fetchQuery(docFilesQuery(data, "a", 2));
    pending.resolve([]);
    await Promise.all([opening, selected]);
    await client.fetchQuery(docFilesQuery(data, "a", 2));
    expect(data.files).toHaveBeenCalledTimes(1);
    await client.fetchQuery(docFilesQuery(data, "a", 3));
    expect(data.files).toHaveBeenCalledWith("a", 3);
  } finally {
    client.clear();
  }
});

test("manifest hints respect explicit versions and skip pages, patches and unpublished docs", async () => {
  const client = new QueryClient();
  const data = { files: mock(async () => []) };
  try {
    await prefetchDocFiles(client, data, "a", "html", 4, "?version=1");
    await prefetchDocFiles(client, data, "b", "page", 4, "");
    await prefetchDocFiles(client, data, "c", "diff", 4, "");
    await prefetchDocFiles(client, data, "d", "files", 0, "");
    expect(data.files).toHaveBeenCalledTimes(1);
    expect(data.files).toHaveBeenCalledWith("a", 1);
  } finally {
    client.clear();
  }
});

test("opening a doc resumes drafts only after authenticating the detail request", async () => {
  const doc = { id: "doc_example" } as DocDetail;
  const signal = new AbortController().signal;
  const ticket = { generation: 4, epoch: 2 };
  const epoch = spyOn(draftImages, "epoch").mockResolvedValue(ticket);
  const resume = spyOn(draftImages, "resume").mockResolvedValue(undefined);
  const clear = spyOn(draftImages, "clear").mockResolvedValue(undefined);
  const detail = spyOn(docApi, "detail").mockResolvedValue(doc);
  try {
    expect(await loadDoc(doc.id, signal, true)).toBe(doc);
    expect(resume).toHaveBeenCalledWith(ticket);
    expect(await loadDoc(doc.id, signal, false)).toBe(doc);
    expect(epoch).toHaveBeenCalledTimes(1);
    detail.mockRejectedValue(new DocApiError(401, null, "Signed out"));
    await expect(loadDoc(doc.id, signal, false)).rejects.toThrow("Signed out");
    expect(clear).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
  } finally {
    epoch.mockRestore();
    resume.mockRestore();
    clear.mockRestore();
    detail.mockRestore();
  }
});

test("comment saves and simultaneous live events share a refresh per doc", async () => {
  const client = new QueryClient();
  const invalidate = spyOn(client, "invalidateQueries");
  try {
    await Promise.all([refreshDoc(client, "a"), refreshDoc(client, "a"), refreshDoc(client, "b")]);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["doc", "a"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["doc", "b"] });
    await refreshDoc(client, "a");
    expect(invalidate).toHaveBeenCalledTimes(3);
  } finally {
    invalidate.mockRestore();
    client.clear();
  }
});

test("show a saved edit without replacing concurrent replies or a fresher copy of the comment", async () => {
  const client = new QueryClient();
  const key = ["doc", "a"];
  const original = { docId: "a", threadId: "t", id: "opening", body: "Original" };
  const reply = { docId: "a", threadId: "t", id: "reply", body: "Concurrent reply" };
  const detail = {
    id: "a",
    threads: [{ id: "t", comments: [original, reply] }],
  } as unknown as DocDetail;
  client.setQueryData(key, detail);
  const comment = detail.threads[0].comments[0];
  showEditedComment(client, comment, { ...comment, body: "Updated" });
  showEditedComment(client, comment, { ...comment, body: "Late response" });
  expect(client.getQueryData<DocDetail>(key)?.threads[0].comments).toEqual([
    { ...comment, body: "Updated" },
    detail.threads[0].comments[1],
  ]);
  await refreshDoc(client, "a");
  client.clear();
});
