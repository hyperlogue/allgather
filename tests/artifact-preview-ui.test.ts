import { expect, test } from "bun:test";
import { artifactGuide } from "../cli/artifact-guide.ts";
import type { ArtifactDetail, ArtifactThread } from "../shared/artifacts.ts";
import { artifactMarkerTargets } from "../web/artifact/artifact-navigation.ts";
import { installAssetRelay } from "../web/artifact/asset-relay/preview.ts";
import { relayedAssetCall } from "../web/artifact/asset-relay/workspace.ts";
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
    previewLinkAction(`${app}/artifact-workspace/artifact_Zs9AH?version=2#plan`, false, app),
  ).toEqual({
    kind: "artifact",
    id: "artifact_Zs9AH",
    href: "/artifact-workspace/artifact_Zs9AH?version=2#plan",
  });
  expect(
    previewLinkAction(`${app}/?view=artifacts&artifact=artifact_Zs9AH&version=3&x=1#a`, false, app),
  ).toEqual({
    kind: "artifact",
    id: "artifact_Zs9AH",
    href: "/artifact-workspace/artifact_Zs9AH?version=3#a",
  });
});

test("links leaving the app origin need confirmation", () => {
  for (const href of [
    "https://elsewhere.example/artifact-workspace/artifact_Zs?d=secret",
    "http://allgather.example/artifact-workspace/artifact_Zs",
    "https://allgather.example:8443/artifact-workspace/artifact_Zs",
  ])
    expect(previewLinkAction(href, false, app)).toEqual({ kind: "open", href, confirm: true });
});

test("same-origin links in a new tab or outside artifact routes open without confirmation", () => {
  for (const [href, newTab] of [
    [`${app}/artifact-workspace/artifact_Zs`, true],
    [`${app}/api/artifacts`, false],
    [`${app}/?view=tasks`, false],
    [`${app}/artifact-workspace/not-an-artifact`, false],
  ] as const)
    expect(previewLinkAction(href, newTab, app)).toEqual({ kind: "open", href, confirm: false });
});

test("non-web or malformed links are ignored", () => {
  for (const href of ["javascript:alert(1)", "data:text/html,x", "not a url", 7, "x".repeat(9000)])
    expect(previewLinkAction(href, false, app)).toBeNull();
});

test("artifact guides document page links, blocked frames, and the page utility", () => {
  const html = artifactGuide("html"),
    utility = artifactGuide("page-utility");
  for (const text of [
    "image.crossOrigin to anonymous",
    "Worker do not load",
    "confirm the full address",
    "guide page-utility",
  ])
    expect(html).toContain(text);
  for (const text of [
    'import r3 from "/r3/utility.js"',
    "createThread",
    "submit()",
    "isCommentMode()",
    "onCommentModeChange",
    "r3-comment-mode",
    "artifact comments ID",
  ])
    expect(utility).toContain(text);
  expect(utility).not.toMatch(/getTheme|setTheme|createDiscussion/);
  expect(() => artifactGuide("unknown")).toThrow("page-utility");
});

const root = "https://preview.example/ctx/files/";
const relay = (call: (method: string, input: unknown) => Promise<unknown>) =>
  installAssetRelay(root, call as <T>(method: string, input: unknown) => Promise<T>, false);

test("preview asset reads share in-flight requests and run at most six at once", async () => {
  const started: string[] = [];
  const release: (() => void)[] = [];
  const assets = relay(async (method, input) => {
    if (method === "relaysAssets") return true;
    const path = String(input);
    started.push(path);
    await new Promise<void>((resolve) => release.push(resolve));
    return new Blob([path]);
  });
  await Bun.sleep(0);
  const first = assets.readAsset("a.bin");
  expect(assets.readAsset("a.bin")).toBe(first);
  const rest = ["b", "c", "d", "e", "f", "g", "h"].map((name) => assets.readAsset(`${name}.bin`));
  await Bun.sleep(0);
  expect(started).toHaveLength(6);
  release.shift()?.();
  expect(await (await first).text()).toBe("a.bin");
  await Bun.sleep(0);
  expect(started).toHaveLength(7);
  while (release.length) release.shift()?.();
  await Bun.sleep(0);
  while (release.length) release.shift()?.();
  expect(await Promise.all(rest.map(async (blob) => (await blob).text()))).toHaveLength(7);
  expect(assets.readAsset("a.bin")).not.toBe(first);
});

test("bound preview images load eagerly from cached reads and release their object URL", async () => {
  const assets = relay(async (method) =>
    method === "relaysAssets" ? true : new Blob(["image"], { type: "image/png" }),
  );
  const attributes = new Map<string, string>();
  const image = {
    loading: "eager",
    fetchPriority: "auto",
    hasAttribute: (name: string) => attributes.has(name),
    getAttribute: (name: string) => attributes.get(name) ?? null,
    removeAttribute: (name: string) => attributes.delete(name),
    closest: () => null,
    dispatchEvent: () => true,
    set src(value: string) {
      attributes.set("src", value);
    },
  } as unknown as HTMLImageElement;
  const cleanup = assets.bindImage(image, "assets/front.png");
  await Bun.sleep(0);
  expect(attributes.get("src")).toStartWith("blob:");
  const first = attributes.get("src");
  const rebound = assets.bindImage(image, "assets/other.png");
  expect(attributes.has("src")).toBe(false);
  await Bun.sleep(0);
  expect(attributes.get("src")).not.toBe(first);
  cleanup();
  expect(attributes.has("src")).toBe(true);
  rebound();
  expect(attributes.has("src")).toBe(false);
  attributes.set("src", "assets/authored.png");
  expect(() => assets.bindImage(image, "assets/front.png")).toThrow("plain img");
});

test("a preview whose workspace does not relay reads published files from its own origin", async () => {
  const requested: string[] = [];
  const direct = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(String(input));
    return new Response("origin bytes");
  }) as typeof fetch;
  try {
    const calls: string[] = [];
    const assets = relay(async (method) => {
      calls.push(method);
      if (method === "relaysAssets") return false;
      throw new Error("not relayed");
    });
    expect(await (await assets.readAsset("models/a b.bin")).text()).toBe("origin bytes");
    expect(requested).toEqual([`${root}models/a%20b.bin`]);
    expect(calls).toEqual(["relaysAssets"]);
    const attributes = new Map<string, string>();
    const media = {
      autoplay: false,
      preload: "auto",
      hasAttribute: (name: string) => attributes.has(name),
      getAttribute: (name: string) => attributes.get(name) ?? null,
      removeAttribute: (name: string) => attributes.delete(name),
      load: () => {},
      set src(value: string) {
        attributes.set("src", value);
      },
    } as unknown as HTMLMediaElement;
    const release = assets.bindMedia(media, "clips/intro.mp4");
    await Bun.sleep(0);
    expect(attributes.get("src")).toBe(`${root}clips/intro.mp4`);
    release();
    expect(attributes.has("src")).toBe(false);
    attributes.set("src", "authored.mp4");
    expect(() => assets.bindMedia(media, "clips/intro.mp4")).toThrow("without src");
  } finally {
    globalThis.fetch = direct;
  }
});

test("the workspace relays only this version's published files and streams unretained media", async () => {
  const files = [
    {
      path: "clips/long.mp4",
      mediaType: "video/mp4",
      hash: "a".repeat(64),
      byteLength: 64 * 1024 * 1024,
      renderedHash: null,
      rendererRevision: null,
    },
  ];
  const signal = new AbortController().signal;
  expect(relayedAssetCall("getContext", null, "artifact_a", files, signal)).toBeUndefined();
  expect(await relayedAssetCall("relaysAssets", null, "artifact_a", files, signal)).toBe(true);
  await expect(
    relayedAssetCall("readAsset", "missing.bin", "artifact_a", files, signal)!,
  ).rejects.toThrow("not a published file");
  expect(
    await relayedAssetCall(
      "readMedia",
      { path: "clips/long.mp4", eager: true },
      "artifact_a",
      files,
      signal,
    ),
  ).toBeNull();
});
