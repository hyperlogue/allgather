import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PREVIEW_COOKIE } from "../server/preview-contexts.ts";
import { PreviewHost } from "../server/preview-host.ts";
import { previewSupport } from "../server/preview-support.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact, ArtifactPreviewContext } from "../shared/artifacts.ts";
import { operations, type Principal } from "../shared/contracts.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };
const app = "https://app.example";
const page = `<!doctype html><html><head><title>Page</title></head><body><h1>Page</h1>${"<p>pad</p>".repeat(200)}</body></html>`;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "allgather-preview-isolation-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const file = (path: string, mediaType: string, body: string) => ({
    path,
    mediaType,
    base64: Buffer.from(body).toString("base64"),
  });
  const call = <T>(name: "docs_create" | "docs_publish", input: object) =>
    withFixturePublisher(
      w,
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  const html = await call<Artifact>("docs_create", { kind: "html", title: "Isolation" });
  for (const expected_seq of [0, 1])
    await call("docs_publish", {
      artifact_id: html.id,
      expected_seq,
      listen: false,
      content: {
        kind: "html",
        files: [
          file("index.html", "text/html", page),
          file("style.css", "text/css", "h1{color:red}"),
          file("notes.md", "text/markdown", "# Notes"),
        ],
      },
    });
  const files = await call<Artifact>("docs_create", { kind: "files", title: "Media" });
  await call("docs_publish", {
    artifact_id: files.id,
    expected_seq: 0,
    listen: false,
    content: {
      kind: "files",
      files: [
        file("pic.svg", "image/svg+xml", "<svg xmlns='http://www.w3.org/2000/svg'/>"),
        file("notes.md", "text/markdown", "# Notes"),
      ],
    },
  });
  let now = Date.parse("2026-12-03T00:00:00Z");
  const previews = new PreviewHost(w.artifacts!.store, previewSupport, () => now);
  previews.configure({ artifactUrl: "https://*.usercontent.example", applicationOrigin: app });
  const send = (url: string, init: RequestInit & { dest?: string; cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    const target = new URL(url);
    if (!headers.has("host")) headers.set("host", target.host);
    if (init.dest) headers.set("sec-fetch-dest", init.dest);
    if (init.cookie) headers.set("cookie", init.cookie);
    return previews.fetch(
      new Request(`http://127.0.0.1:4390${target.pathname}${target.search}`, { ...init, headers }),
    );
  };
  const enter = async (context: ArtifactPreviewContext, next = context.documentUrl) => {
    const target = new URL(next);
    const response = await send(
      context.enterUrl + encodeURIComponent(target.pathname + target.search),
      { dest: "iframe" },
    );
    return {
      response,
      cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "",
    };
  };
  return {
    html,
    files,
    previews,
    send,
    enter,
    advance: (ms: number) => {
      now += ms;
    },
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a one-use ticket becomes a partitioned cookie for one artifact origin", async () => {
  const f = await fixture();
  try {
    const context = f.previews.create(f.html.id, 1, "index.html", app);
    expect(context.origin).toMatch(/^https:\/\/[0-9a-f]{32}\.usercontent\.example$/);
    expect(context.documentUrl).toBe(`${context.origin}/v/1/index.html`);
    expect(context.gateUrl).toBe(`${context.origin}/r3/gate/1`);
    expect(f.previews.create(f.html.id, 2, "index.html", app).origin).toBe(context.origin);
    const other = f.previews.create(f.files.id, 1, "notes.md", app);
    expect(other.origin).not.toBe(context.origin);
    expect(() => f.previews.create(f.html.id, 1, "index.html", "https://evil.example")).toThrow(
      "configured application origin",
    );

    const { response, cookie } = await f.enter(context);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/v/1/index.html");
    expect(response.headers.get("set-cookie")).toMatch(
      new RegExp(
        `^${PREVIEW_COOKIE}=[\\w-]{43}; Path=/; Max-Age=\\d+; Secure; HttpOnly; SameSite=None; Partitioned$`,
      ),
    );
    expect((await f.enter(context)).response.status).toBe(401);
    expect((await f.send(context.documentUrl, { dest: "iframe", cookie })).status).toBe(200);

    const wrongHost = f.previews.create(f.html.id, 1, "index.html", app);
    const target = new URL(wrongHost.enterUrl);
    target.host = new URL(other.origin).host;
    expect((await f.send(`${target.href}%2Fv%2F1%2Findex.html`, { dest: "iframe" })).status).toBe(
      404,
    );
    expect((await f.enter(wrongHost)).response.status).toBe(401);

    for (const next of ["//evil.example/v/1/x", "https://evil.example/v/1/x", "/api/x", "v/1/x"]) {
      const fresh = f.previews.create(f.html.id, 1, "index.html", app);
      const rejected = await f.send(fresh.enterUrl + encodeURIComponent(next), { dest: "iframe" });
      expect([next, rejected.status, rejected.headers.get("set-cookie")]).toEqual([
        next,
        400,
        null,
      ]);
    }
    const scripted = f.previews.create(f.html.id, 1, "index.html", app);
    expect(
      (await f.send(`${scripted.enterUrl}%2Fv%2F1%2Findex.html`, { dest: "empty" })).status,
    ).toBe(403);
    const stale = f.previews.create(f.html.id, 1, "index.html", app);
    f.advance(61_000);
    expect((await f.enter(stale)).response.status).toBe(401);
  } finally {
    f.close();
  }
});

test("a grant reads only its own artifact, from its own origin, inside a frame", async () => {
  const f = await fixture();
  try {
    const context = f.previews.create(f.html.id, 1, "index.html", app);
    const other = f.previews.create(f.files.id, 1, "notes.md", app);
    const { cookie } = await f.enter(context);
    const { cookie: otherCookie } = await f.enter(other);
    const style = `${context.origin}/v/1/style.css`;
    const ok = await f.send(style, { dest: "style", cookie });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("h1{color:red}");
    expect(ok.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect((await f.send(`${context.origin}/v/2/style.css`, { cookie })).status).toBe(200);
    expect((await f.send(`${context.origin}/v/3/style.css`, { cookie })).status).toBe(404);

    const denied: [string, Promise<Response>, number][] = [
      ["no cookie", f.send(style), 401],
      ["another artifact's cookie", f.send(style, { cookie: otherCookie }), 401],
      [
        "cookie replayed on another artifact's host",
        f.send(`${other.origin}/v/1/style.css`, { cookie }),
        401,
      ],
      ["forged cookie", f.send(style, { cookie: `${PREVIEW_COOKIE}=${"A".repeat(43)}` }), 401],
      ["top-level navigation", f.send(context.documentUrl, { dest: "document", cookie }), 403],
      ["service worker", f.send(style, { dest: "serviceworker", cookie }), 403],
      [
        "service worker header",
        f.send(style, { cookie, headers: { "service-worker": "script" } }),
        403,
      ],
      [
        "cross-site subresource",
        f.send(style, { dest: "style", cookie, headers: { "sec-fetch-site": "cross-site" } }),
        403,
      ],
      [
        "same-site subresource",
        f.send(style, { dest: "empty", cookie, headers: { "sec-fetch-site": "same-site" } }),
        403,
      ],
      ["write", f.send(style, { method: "POST", body: "x", cookie }), 405],
      ["traversal", f.send(`${context.origin}/v/1/..%2Fsecret`, { cookie }), 404],
      ["malformed", f.send(`${context.origin}/v/1/%E0%A4%A`, { cookie }), 404],
      ["application route", f.send(`${context.origin}/api/session`, { cookie }), 404],
    ];
    for (const [label, pending, status] of denied) {
      const response = await pending;
      expect([label, response.status]).toEqual([label, status]);
      expect(await response.text()).not.toContain("color:red");
    }
    const framed = await f.send(context.documentUrl, { dest: "iframe" });
    expect(framed.status).toBe(401);
    expect(framed.headers.get("content-security-policy")).toMatch(
      /^default-src 'none'; script-src 'sha256-[\w+/=]+'$/,
    );
    expect(await framed.text()).toContain("r3-preview-unauthorized");

    f.previews.revokeArtifact(f.html.id);
    expect((await f.send(style, { cookie })).status).toBe(401);
    expect((await f.send(`${other.origin}/v/1/notes.md`, { cookie: otherCookie })).status).toBe(
      200,
    );
    f.advance(13 * 60 * 60 * 1000);
    expect((await f.send(`${other.origin}/v/1/notes.md`, { cookie: otherCookie })).status).toBe(
      401,
    );
    const again = f.previews.create(f.files.id, 1, "notes.md", app);
    const renewed = await f.enter(again);
    f.previews.close();
    expect(
      (await f.send(again.documentUrl, { dest: "iframe", cookie: renewed.cookie })).status,
    ).toBe(401);
  } finally {
    f.close();
  }
});

test("published documents keep a real origin under the artifact policy", async () => {
  const f = await fixture();
  try {
    const context = f.previews.create(f.html.id, 1, "index.html", app);
    const { cookie } = await f.enter(context, context.gateUrl);
    const responses: [string, Response][] = [];
    const record = async (label: string, response: Promise<Response>) => {
      responses.push([label, await response]);
      return responses.at(-1)![1];
    };
    const document = await record(
      "document",
      f.send(context.documentUrl, { dest: "iframe", cookie }),
    );
    expect(document.headers.get("cache-control")).toBe("private, no-cache");
    const body = await document.text();
    const runtime =
      /^<!doctype html><html><head><script src="(\/r3\/runtime-[0-9a-f]{32}\.js)" data-r3="([^"]*)"><\/script>/.exec(
        body,
      );
    expect(JSON.parse(runtime![2]!.replaceAll("&quot;", '"'))).toEqual({
      applicationOrigin: app,
      artifactId: f.html.id,
      versionSeq: 1,
      entryPath: "index.html",
      resourceRoot: `${context.origin}/v/1/`,
      presentation: "document",
      capture: false,
    });
    expect(body.replace(/<script src="\/r3\/runtime-[^>]*><\/script>/, "")).toBe(page);
    const script = await record("runtime", f.send(context.origin + runtime![1], { cookie }));
    expect(script.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toStartWith("(() => { const script = document.currentScript;");
    expect(
      (await f.send(`${context.origin}/r3/runtime-${"0".repeat(32)}.js`, { cookie })).status,
    ).toBe(404);
    expect(
      (
        await record(
          "revalidated",
          f.send(context.documentUrl, {
            dest: "iframe",
            cookie,
            headers: { "if-none-match": document.headers.get("etag")! },
          }),
        )
      ).status,
    ).toBe(304);
    const zipped = await record(
      "gzip",
      f.send(context.documentUrl, {
        dest: "iframe",
        cookie,
        headers: { "accept-encoding": "gzip" },
      }),
    );
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    const raw = await record("fetched", f.send(context.documentUrl, { dest: "empty", cookie }));
    expect(await raw.text()).toBe(page);
    expect(raw.headers.get("cache-control")).toContain("immutable");
    const markdown = await record(
      "markdown",
      f.send(`${context.origin}/v/1/notes.md`, { dest: "iframe", cookie }),
    );
    expect(await markdown.text()).toMatch(
      /<main><h1[^>]*>Notes<\/h1>\s*<\/main><script src="\/r3\/runtime-[0-9a-f]{32}\.js" data-r3="[^"]*" data-r3-markdown><\/script><\/body><\/html>$/,
    );
    expect(
      await (await record("source", f.send(`${context.origin}/v/1/notes.md`, { cookie }))).text(),
    ).toBe("# Notes");
    const utility = await record(
      "utility",
      f.send(`${context.origin}/allgather/utility.js`, { cookie }),
    );
    expect(utility.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const module = await utility.text();
    expect(module).toContain("export { allgather, allgather as r3 }; export default allgather;");
    expect(
      await (await record("legacy", f.send(`${context.origin}/r3/utility.js`, { cookie }))).text(),
    ).toBe(module);
    await record("gate", f.send(context.gateUrl, { dest: "iframe", cookie }));
    await record("check", f.send(`${context.origin}/r3/check`, { cookie }));
    await record("head", f.send(context.documentUrl, { dest: "iframe", cookie, method: "HEAD" }));
    await record(
      "missing",
      f.send(`${context.origin}/v/1/missing.html`, { dest: "iframe", cookie }),
    );
    await record("unknown", f.send(`${context.origin}/elsewhere`, { cookie }));
    for (const [label, response] of responses) {
      const policy = response.headers.get("content-security-policy") ?? "";
      expect([label, policy]).toEqual([
        label,
        expect.stringContaining(
          "sandbox allow-scripts allow-same-origin allow-downloads allow-forms",
        ),
      ]);
      for (const directive of [
        "default-src 'none'",
        "connect-src 'self';",
        `frame-ancestors ${app}`,
        "frame-src 'none'",
        "form-action 'none'",
        "webrtc 'block'",
      ])
        expect([label, policy]).toEqual([label, expect.stringContaining(directive)]);
      expect(policy).not.toMatch(/allow-(top-navigation|popups|modals)/);
      expect([label, response.headers.get("connection-allowlist")]).toEqual([
        label,
        `("${context.origin}/v/*" "${context.origin}/r3/*" "${context.origin}/allgather/*"); webrtc=block; redirects=block`,
      ]);
      expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }

    const media = f.previews.create(f.files.id, 1, "pic.svg", app);
    expect(media.presentation).toBe("media");
    expect(media.documentUrl).toBe(`${media.origin}/r3/media/1/pic.svg`);
    const entered = await f.enter(media);
    const frame = await f.send(media.documentUrl, { dest: "iframe", cookie: entered.cookie });
    expect(await frame.text()).toContain(`<img src="${media.origin}/v/1/pic.svg"`);
  } finally {
    f.close();
  }
});

test("external connections apply to one version and end with the next protected visit", async () => {
  const f = await fixture();
  try {
    expect(() => f.previews.create(f.files.id, 1, "notes.md", app, "external")).toThrow(
      "Only HTML artifacts",
    );
    expect(() => f.previews.create(f.html.id, 1, "index.html", app, "everything")).toThrow(
      "Preview network",
    );
    const external = f.previews.create(f.html.id, 1, "index.html", app, "external");
    const { cookie } = await f.enter(external, external.gateUrl);
    const policy = async (seq: number) =>
      (await f.send(`${external.origin}/v/${seq}/index.html`, { dest: "iframe", cookie })).headers;
    const allowed = await policy(1);
    expect(allowed.get("content-security-policy")).toContain(
      "connect-src 'self' http: https: ws: wss:",
    );
    expect(allowed.get("content-security-policy")).not.toContain("webrtc 'block'");
    expect(allowed.get("connection-allowlist")).toBeNull();
    const untouched = await policy(2);
    expect(untouched.get("content-security-policy")).toContain("connect-src 'self';");
    expect(untouched.get("connection-allowlist")).not.toBeNull();

    const blocked = f.previews.create(f.html.id, 2, "index.html", app, "blocked");
    const next = new URL(blocked.gateUrl);
    const reentered = await f.send(blocked.enterUrl + encodeURIComponent(next.pathname), {
      dest: "iframe",
      cookie,
    });
    expect(reentered.headers.get("set-cookie")).toStartWith(`${cookie};`);
    expect((await policy(1)).get("content-security-policy")).toContain("connect-src 'self';");
  } finally {
    f.close();
  }
});
