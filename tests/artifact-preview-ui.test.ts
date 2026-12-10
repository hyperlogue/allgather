import { expect, test } from "bun:test";
import { artifactGuide } from "../cli/artifact-guide.ts";
import type { ArtifactDetail, ArtifactThread } from "../shared/artifacts.ts";
import { artifactMarkerTargets } from "../web/artifact/artifact-navigation.ts";
import { requestHandoff, settleHandoff } from "../web/artifact/handoff-request.ts";
import { createPreviewAssets } from "../web/artifact/preview-assets.ts";
import { previewBridgeCall } from "../web/artifact/preview-bridge.ts";
import { previewLinkAction } from "../web/artifact/preview-links.ts";

const thread = (id: string, status: ArtifactThread["status"]) =>
  ({
    id,
    artifactId: "artifact_markers",
    status,
    target: { kind: "rendered", versionSeq: 1, path: "index.html", locator: null },
    createdAt: "2026-11-13T00:00:00.000Z",
    updatedAt: "2026-11-13T00:00:00.000Z",
    statusUnsent: false,
    comments: [],
    claim: null,
  }) as unknown as ArtifactThread;
const detail = (threads: ArtifactThread[]) =>
  ({ id: "artifact_markers", threads, placements: [] }) as unknown as ArtifactDetail;

test("rendered markers show only the selected discussion queue and flag resolved threads", () => {
  const open = thread("open-thread", "open"),
    resolved = thread("resolved-thread", "resolved"),
    artifact = detail([open, resolved]);
  expect(artifactMarkerTargets(artifact, 1, "open")).toEqual([
    expect.objectContaining({ threadId: "open-thread", resolved: false }),
  ]);
  expect(artifactMarkerTargets(artifact, 1, "resolved")).toEqual([
    expect.objectContaining({ threadId: "resolved-thread", resolved: true }),
  ]);
  expect(artifactMarkerTargets(artifact, 2, "open")).toEqual([]);
  expect(artifactMarkerTargets(detail([open]), 1, "resolved")).toEqual([]);
});

const app = "https://allgather.example";

test("artifact links on the app origin open in the artifact workspace", () => {
  expect(
    previewLinkAction(`${app}/doc/doc_Zs9AH123456789abcdefgh?version=2#plan`, false, app),
  ).toEqual({
    kind: "artifact",
    id: "doc_Zs9AH123456789abcdefgh",
    href: "/doc_Zs9AH123456789abcdefgh?version=2#plan",
  });
  expect(previewLinkAction(`${app}/doc_Zs9AH123456789abcdefgh#plan`, false, app)).toEqual({
    kind: "artifact",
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
    kind: "artifact",
    id: "doc_Zs9AH123456789abcdefgh",
    href: "/doc_Zs9AH123456789abcdefgh?version=3#a",
  });
});

test("links leaving the app origin need confirmation", () => {
  for (const href of [
    "https://elsewhere.example/doc/artifact_Zs?d=secret",
    "http://allgather.example/doc/artifact_Zs",
    "https://allgather.example:8443/doc/artifact_Zs",
  ])
    expect(previewLinkAction(href, false, app)).toEqual({ kind: "open", href, confirm: true });
});

test("same-origin links in a new tab or outside artifact routes open without confirmation", () => {
  for (const [href, newTab] of [
    [`${app}/doc/artifact_Zs`, true],
    [`${app}/api/docs`, false],
    [`${app}/?view=tasks`, false],
    [`${app}/doc/not-an-artifact`, false],
  ] as const)
    expect(previewLinkAction(href, newTab, app)).toEqual({ kind: "open", href, confirm: false });
});

test("non-web or malformed links are ignored", () => {
  for (const href of ["javascript:alert(1)", "data:text/html,x", "not a url", 7, "x".repeat(9000)])
    expect(previewLinkAction(href, false, app)).toBeNull();
});

test("artifact guides document native page loading, blocked frames, and the page utility", () => {
  const html = artifactGuide("html"),
    utility = artifactGuide("page-utility");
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
    "Send to agents picker",
    "isCommentMode()",
    "onCommentModeChange",
    "allgather-comment-mode",
    "artifact comments ID",
  ])
    expect(utility).toContain(text);
  expect(utility).not.toMatch(/getTheme|setTheme|createDiscussion/);
  expect(() => artifactGuide("unknown")).toThrow("page-utility");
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

test("page utility submit lets the human choose recipients in the Send to agents picker", async () => {
  const context = {
    artifactId: "doc_handoff",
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
      throw new Error("Invalid artifact request");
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
