import { expect, test } from "bun:test";
import { docGuide } from "../cli/doc-guide.ts";
import type { DocDetail, DocThread } from "../shared/docs.ts";
import { docMarkerTargets } from "../web/doc/doc-navigation.ts";
import { handoffAgents, requestHandoff, settleHandoff } from "../web/doc/handoff-request.ts";
import { createPreviewAssets } from "../web/doc/preview-assets.ts";
import { previewBridgeCall } from "../web/doc/preview-bridge.ts";
import { previewLinkAction } from "../web/doc/preview-links.ts";

test("handoff defaults to the latest publisher and respects an explicit choice", () => {
  const other = {
    session_id: "other",
    label: "Other",
    selected: false,
    ready: true,
    direct_push: true,
  };
  const publisher = {
    session_id: "publisher",
    label: "Publisher",
    selected: true,
    ready: true,
    direct_push: true,
  };
  const recipients = [other, publisher];
  expect(handoffAgents(recipients, null).target).toBe(publisher);
  expect(handoffAgents(recipients, other.session_id).target).toBe(other);
  expect(handoffAgents([publisher], other.session_id).target).toBeUndefined();
  expect(handoffAgents([other, { ...publisher, direct_push: false }], null).target).toBeUndefined();
});

test("connected background watches can be chosen without becoming automatic defaults", () => {
  const watch = {
    session_id: "publisher",
    label: "Publisher",
    selected: true,
    ready: true,
    direct_push: false,
  };
  const cli = { ...watch, session_id: "watcher:client:name:review", selected: false };
  const offline = { ...watch, session_id: "offline", ready: false };
  const recipients = [watch, cli, offline];
  expect(handoffAgents(recipients, null)).toEqual({ agents: [watch, cli], target: undefined });
  expect(handoffAgents(recipients, watch.session_id).target).toBe(watch);
  expect(handoffAgents(recipients, cli.session_id).target).toBe(cli);
  expect(handoffAgents([cli, offline], watch.session_id).target).toBeUndefined();
});

const thread = (id: string, status: DocThread["status"]) =>
  ({
    id,
    docId: "doc_markers",
    status,
    target: { kind: "rendered", versionSeq: 1, path: "index.html", locator: null },
    createdAt: "2026-11-13T00:00:00.000Z",
    updatedAt: "2026-11-13T00:00:00.000Z",
    statusUnsent: false,
    comments: [],
    claim: null,
  }) as unknown as DocThread;
const detail = (threads: DocThread[]) =>
  ({ id: "doc_markers", threads, placements: [] }) as unknown as DocDetail;

test("rendered markers show only the selected discussion queue and flag resolved threads", () => {
  const open = thread("open-thread", "open"),
    resolved = thread("resolved-thread", "resolved"),
    doc = detail([open, resolved]);
  expect(docMarkerTargets(doc, 1, "open")).toEqual([
    expect.objectContaining({ threadId: "open-thread", resolved: false }),
  ]);
  expect(docMarkerTargets(doc, 1, "resolved")).toEqual([
    expect.objectContaining({ threadId: "resolved-thread", resolved: true }),
  ]);
  expect(docMarkerTargets(doc, 2, "open")).toEqual([]);
  expect(docMarkerTargets(detail([open]), 1, "resolved")).toEqual([]);
});

test("markers use matching placements only when the thread has no native target for the version", () => {
  const doc = detail([thread("first", "open"), thread("second", "open")]);
  const target = { kind: "rendered" as const, versionSeq: 2, path: "placed.html", locator: null };
  const placement = {
    threadId: "second",
    docId: doc.id,
    target,
    state: "anchored" as const,
    createdAt: "",
    updatedAt: "",
  };
  doc.placements = [
    { ...placement, threadId: "first", state: "ambiguous" },
    { ...placement, target: { ...target, versionSeq: 1 } },
    placement,
  ];
  expect(docMarkerTargets(doc, 2, "open")).toEqual([
    { threadId: "second", target, resolved: false },
  ]);
  expect(docMarkerTargets(doc, 1, "open").map((marker) => marker.target.path)).toEqual([
    "index.html",
    "index.html",
  ]);
});

const app = "https://allgather.example";

test("doc links on the app origin open in the doc workspace", () => {
  expect(
    previewLinkAction(`${app}/doc/doc_Zs9AH123456789abcdefgh?version=2#plan`, false, app),
  ).toEqual({
    kind: "doc",
    id: "doc_Zs9AH123456789abcdefgh",
    href: "/doc_Zs9AH123456789abcdefgh?version=2#plan",
  });
  expect(previewLinkAction(`${app}/doc_Zs9AH123456789abcdefgh#plan`, false, app)).toEqual({
    kind: "doc",
    id: "doc_Zs9AH123456789abcdefgh",
    href: "/doc_Zs9AH123456789abcdefgh#plan",
  });
  expect(
    previewLinkAction(
      `${app}/?view=library&doc=doc_Zs9AH123456789abcdefgh&version=3&x=1#a`,
      false,
      app,
    ),
  ).toEqual({
    kind: "doc",
    id: "doc_Zs9AH123456789abcdefgh",
    href: "/doc_Zs9AH123456789abcdefgh?version=3#a",
  });
});

test("links leaving the app origin need confirmation", () => {
  for (const href of [
    "https://elsewhere.example/doc/doc_Zs?d=secret",
    "http://allgather.example/doc/doc_Zs",
    "https://allgather.example:8443/doc/doc_Zs",
  ])
    expect(previewLinkAction(href, false, app)).toEqual({ kind: "open", href, confirm: true });
});

test("same-origin links in a new tab or outside doc routes open without confirmation", () => {
  for (const [href, newTab] of [
    [`${app}/doc/doc_Zs`, true],
    [`${app}/api/docs`, false],
    [`${app}/?view=tasks`, false],
    [`${app}/doc/not-an-doc`, false],
  ] as const)
    expect(previewLinkAction(href, newTab, app)).toEqual({ kind: "open", href, confirm: false });
});

test("non-web or malformed links are ignored", () => {
  for (const href of ["javascript:alert(1)", "data:text/html,x", "not a url", 7, "x".repeat(9000)])
    expect(previewLinkAction(href, false, app)).toBeNull();
});

test("doc guides document native page loading, blocked frames, and the page utility", () => {
  const html = docGuide("html"),
    utility = docGuide("page-utility");
  for (const text of [
    "image.crossOrigin set to anonymous",
    "an origin of its own",
    "HTTP cache",
    "service workers do not register",
    "<iframe src>, <object> and <embed> do not load",
    "confirm the full address",
    "guide page-utility",
  ])
    expect(html).toContain(text);
  for (const text of [
    'import allgather from "/allgather/utility.js"',
    "/r3/utility.js or style .r3-comment-mode keep working",
    "createThread",
    "submit()",
    "default agent",
    "isCommentMode()",
    "onCommentModeChange",
    "allgather-comment-mode",
    "doc comments ID",
  ])
    expect(utility).toContain(text);
  expect(utility).not.toMatch(/getTheme|setTheme|createDiscussion/);
  expect(() => docGuide("unknown")).toThrow("page-utility");
});

const root = "https://a1.usercontent.example/v/3/";

test("page assets are ordinary same-origin addresses under the version", async () => {
  const requested: string[] = [];
  const direct = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return new Response("origin bytes", { status: requested.length === 1 ? 200 : 404 });
  }) as typeof fetch;
  try {
    const assets = createPreviewAssets(root);
    expect(await (await assets.readAsset("models/a b.bin")).text()).toBe("origin bytes");
    await expect(assets.readAsset("missing.bin")).rejects.toThrow("not a published file");
    expect(requested).toEqual([`${root}models/a%20b.bin`, `${root}missing.bin`]);
    const element = <T extends object>(extra: T) => {
      const attributes = new Map<string, string>();
      return {
        attributes,
        node: {
          ...extra,
          hasAttribute: (name: string) => attributes.has(name),
          getAttribute: (name: string) => attributes.get(name) ?? null,
          removeAttribute: (name: string) => attributes.delete(name),
          closest: () => null,
          set src(value: string) {
            attributes.set("src", value);
          },
        },
      };
    };
    const image = element({ loading: "auto", fetchPriority: "auto" });
    const first = assets.bindImage(image.node as unknown as HTMLImageElement, "assets/front.png");
    expect(image.attributes.get("src")).toBe(`${root}assets/front.png`);
    expect(image.node.loading).toBe("lazy");
    const rebound = assets.bindImage(image.node as unknown as HTMLImageElement, "assets/b.png");
    expect(image.attributes.get("src")).toBe(`${root}assets/b.png`);
    first();
    expect(image.attributes.has("src")).toBe(true);
    rebound();
    expect(image.attributes.has("src")).toBe(false);
    image.attributes.set("src", "assets/authored.png");
    expect(() =>
      assets.bindImage(image.node as unknown as HTMLImageElement, "assets/front.png"),
    ).toThrow("plain img");
    let loads = 0;
    const media = element({ load: () => loads++ });
    const release = assets.bindMedia(media.node as unknown as HTMLMediaElement, "clips/intro.mp4");
    expect(media.attributes.get("src")).toBe(`${root}clips/intro.mp4`);
    release();
    expect(media.attributes.has("src")).toBe(false);
    expect(loads).toBe(1);
    media.attributes.set("src", "authored.mp4");
    expect(() =>
      assets.bindMedia(media.node as unknown as HTMLMediaElement, "clips/intro.mp4"),
    ).toThrow("without src");
  } finally {
    globalThis.fetch = direct;
  }
});

test("page utility submit waits for the workspace handoff outcome", async () => {
  const context = {
    docId: "doc_handoff",
    versionSeq: 1,
    path: "index.html",
    resourceRoot: "/",
    representation: "rendered" as const,
    state: "active" as const,
  };
  const submitted: unknown[] = [],
    opened: string[] = [];
  const api = {
    addThread: async () => {
      throw new Error("unused");
    },
    comment: async () => {
      throw new Error("unused");
    },
    submit: async (...args: unknown[]) => {
      submitted.push(args);
      throw new Error("Invalid doc request");
    },
    handoff: (id: string) => {
      opened.push(id);
      return requestHandoff(id, () => true);
    },
  };
  const theme = { get: () => null, set: () => {} };
  const call = () => previewBridgeCall("submit", undefined, context, detail([]), api, true, theme);
  const sent = call();
  settleHandoff("doc_handoff", { notification: { state: "sent" } });
  expect(await sent).toEqual({ notification: { state: "sent" } });
  expect(opened).toEqual(["doc_handoff"]);
  expect(submitted).toEqual([]);
  const closed = call();
  settleHandoff("doc_other", { notification: { state: "sent" } });
  settleHandoff("doc_handoff", { notification: { state: "none" } });
  expect(await closed).toEqual({ notification: { state: "none" } });
  const first = requestHandoff("doc_handoff", () => true),
    second = requestHandoff("doc_handoff", () => true);
  expect(await first).toEqual({ notification: { state: "none" } });
  settleHandoff("doc_handoff", { notification: { state: "queued" } });
  expect(await second).toEqual({ notification: { state: "queued" } });
  await expect(requestHandoff("doc_handoff", () => false)).rejects.toThrow("Send to agents");
});
