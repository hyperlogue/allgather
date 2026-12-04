import { createHash } from "node:crypto";
import {
  ArtifactError,
  requireArtifactPath,
  requireSequence,
} from "../shared/artifact-validation.ts";
import { type ArtifactPreviewContext, artifactMediaKind } from "../shared/artifacts.ts";
import { matchesEntityTag } from "./artifact-http.ts";
import { artifactResourceResponse } from "./artifact-resources.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { acceptsGzip, gzipBody } from "./compress.ts";
import { HTML_TEMPLATE_REVISION, HtmlTemplates } from "./html-preview.ts";
import {
  PreviewContexts,
  type PreviewGrant,
  type PreviewOrigins,
  type PreviewScope,
  previewFileUrl,
  previewPolicy,
} from "./preview-contexts.ts";
import { previewGateDocument } from "./preview-gate.ts";

export interface PreviewSupport {
  runtime(): string;
  config(scope: PreviewScope): string;
  utility(scope: PreviewScope): string;
}

const UNAUTHORIZED_SCRIPT =
  'parent.postMessage({type:"r3-preview-unauthorized",contextId:window.name},"*")';
const UNAUTHORIZED_POLICY = `default-src 'none'; script-src 'sha256-${createHash("sha256").update(UNAUTHORIZED_SCRIPT).digest("base64")}'`;
const closedHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};
const frameRequest = (request: Request) =>
  ["iframe", "frame"].includes(request.headers.get("sec-fetch-dest") ?? "");

// Each artifact has its own origin. This host serves that origin's published
// bytes and review support, authorized by a cookie the application granted.
// It has no application routes, upstream fetch, repo, filesystem path, or shell.
export class PreviewHost {
  private readonly contexts: PreviewContexts;
  private readonly templates = new HtmlTemplates();
  private script: { source: string; path: string } | null = null;
  constructor(
    private readonly artifacts: ArtifactStore,
    private readonly support: PreviewSupport,
    now?: () => number,
  ) {
    this.contexts = new PreviewContexts(artifacts, now);
  }
  configure(origins: PreviewOrigins): void {
    this.contexts.configure(origins);
  }
  create(
    artifactId: string,
    seq: number,
    path: string,
    applicationOrigin: string,
    network?: unknown,
  ): ArtifactPreviewContext {
    return this.contexts.create(artifactId, seq, path, applicationOrigin, network);
  }
  revokeArtifact(id: string): void {
    this.contexts.revokeArtifact(id);
  }
  close(): void {
    this.contexts.close();
  }

  private denied(request: Request, error: unknown): Response {
    const status = error instanceof ArtifactError ? error.status : 500;
    const message = error instanceof ArtifactError ? error.message : "Preview request failed";
    if (status === 401 && frameRequest(request))
      return new Response(
        `<!doctype html><meta charset="utf-8"><title>AllGather preview</title><p>${message}</p><script>${UNAUTHORIZED_SCRIPT}</script>`,
        {
          status,
          headers: {
            ...closedHeaders,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": UNAUTHORIZED_POLICY,
          },
        },
      );
    return new Response(message, {
      status,
      headers: {
        ...closedHeaders,
        "content-type": "text/plain; charset=utf-8",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { ...closedHeaders, allow: "GET, HEAD" } });
    const destination = request.headers.get("sec-fetch-dest");
    if (destination === "document")
      return this.denied(
        request,
        new ArtifactError("Open this artifact from AllGather to render it.", 403),
      );
    if (request.headers.get("service-worker") === "script" || destination === "serviceworker")
      return this.denied(
        request,
        new ArtifactError("Service workers are unavailable in artifact previews", 403),
      );
    const url = new URL(request.url);
    if (url.pathname === "/r3/enter") {
      try {
        if (!frameRequest(request) && destination !== null)
          throw new ArtifactError("Preview sessions start in the workspace frame", 403);
        const { next, cookie } = this.contexts.enter(request);
        return new Response(null, {
          status: 302,
          headers: { ...closedHeaders, location: next, "set-cookie": cookie },
        });
      } catch (error) {
        return this.denied(request, error);
      }
    }
    let grant: PreviewGrant;
    try {
      grant = this.contexts.forRequest(request);
      const site = request.headers.get("sec-fetch-site");
      if (site && site !== "same-origin" && !frameRequest(request))
        throw new ArtifactError("Published files are readable only from their own origin", 403);
    } catch (error) {
      return this.denied(request, error);
    }
    const base = this.contexts.scope(grant, 0, "");
    try {
      const { scope, response } = await this.respond(request, url, grant);
      for (const [name, value] of previewPolicy(scope ?? base)) response.headers.set(name, value);
      if (
        !response.headers.has("accept-ranges") &&
        /^text\/(html|javascript)\b/.test(response.headers.get("content-type") ?? "")
      ) {
        response.headers.append("vary", "Accept-Encoding");
        if (response.status === 200 && response.body && acceptsGzip(request)) {
          let body = new Uint8Array(await response.arrayBuffer());
          if (body.byteLength >= 1024) {
            body = await gzipBody(body);
            response.headers.set("content-encoding", "gzip");
          }
          response.headers.set("content-length", String(body.byteLength));
          return new Response(body, { status: response.status, headers: response.headers });
        }
      }
      return response;
    } catch (error) {
      const headers = previewPolicy(base);
      headers.set("content-type", "text/plain; charset=utf-8");
      headers.set("cache-control", "no-store");
      return new Response(
        error instanceof ArtifactError ? error.message : "Preview request failed",
        { status: error instanceof ArtifactError ? error.status : 500, headers },
      );
    }
  }

  private runtime(): { source: string; path: string } {
    if (!this.script) {
      const source = this.support.runtime();
      this.script = {
        source,
        path: `/r3/runtime-${createHash("sha256").update(source).digest("hex").slice(0, 32)}.js`,
      };
    }
    return this.script;
  }

  private runtimeScript(scope: PreviewScope, attributes = ""): string {
    const config = this.support
      .config(scope)
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;");
    return `<script src="${this.runtime().path}" data-r3="${config}"${attributes}></script>`;
  }

  private async respond(
    request: Request,
    url: URL,
    grant: PreviewGrant,
  ): Promise<{ scope?: PreviewScope; response: Response }> {
    const path = url.pathname;
    const plain = (body: string | null, status = 200, headers: HeadersInit = {}) =>
      new Response(request.method === "HEAD" ? null : body, {
        status,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          ...headers,
        },
      });
    const versioned = (prefix: string) => {
      const match = new RegExp(`^${prefix}/(\\d{1,9})(?:/(.*))?$`).exec(path);
      if (!match) return null;
      let filePath = "";
      try {
        filePath = decodeURIComponent(match[2] ?? "");
      } catch {
        throw new ArtifactError("Published resource not found", 404);
      }
      return { seq: requireSequence(Number(match[1])), filePath };
    };
    // The blocked check really responds. Success means the browser ignored the
    // allowlist; a 404 or an intentionally broken address is not a policy proof.
    if (path === "/r3/check" || path === "/outside/check") return { response: plain(null, 204) };
    if (path.startsWith("/r3/runtime-")) {
      const runtime = this.runtime();
      if (path !== runtime.path) return { response: plain("Published resource not found", 404) };
      return {
        response: plain(runtime.source, 200, {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "private, max-age=31536000, immutable",
        }),
      };
    }
    if (path === "/allgather/utility.js" || path === "/r3/utility.js") {
      const script = this.support.utility(this.contexts.scope(grant, 0, ""));
      const etag = `W/"${createHash("sha256").update(script).digest("hex")}"`;
      const reused = matchesEntityTag(request, etag);
      return {
        response: plain(reused ? null : script, reused ? 304 : 200, {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "private, no-cache",
          etag,
        }),
      };
    }
    const gate = versioned("/r3/gate");
    if (gate) {
      this.artifacts.version(grant.artifactId, gate.seq);
      const scope = this.contexts.scope(grant, gate.seq, "");
      return {
        scope,
        response: plain(previewGateDocument(scope), 200, {
          "content-type": "text/html; charset=utf-8",
        }),
      };
    }
    const mediaDocument = versioned("/r3/media");
    if (mediaDocument) {
      const filePath = requireArtifactPath(mediaDocument.filePath);
      const file = this.artifacts.file(grant.artifactId, mediaDocument.seq, filePath);
      const kind = artifactMediaKind(file.mediaType);
      if (!kind) return { response: plain("Media resource not found", 404) };
      const scope = this.contexts.scope(grant, mediaDocument.seq, filePath, true);
      const tag = kind === "image" ? "img" : kind;
      // SVG bytes are an image resource on the artifact origin, never inline
      // markup or an application-origin blob document.
      const src = previewFileUrl(scope, filePath)
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;");
      const layout =
        kind === "video"
          ? "html{overflow:hidden}video{display:block;width:100%;height:auto}"
          : "body{min-height:100vh;display:grid;place-items:center}img{max-width:100%;max-height:100vh}audio{width:min(90%,40rem)}";
      return {
        scope,
        response: plain(
          `<!doctype html><html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Media preview</title><style>body{margin:0;background:#171717}${layout}</style><${tag} src="${src}" ${kind === "image" ? 'alt="Published image"' : 'controls preload="metadata"'}${kind === "video" ? " muted" : ""}></${tag}>${this.runtimeScript(scope)}</html>`,
          200,
          { "content-type": "text/html; charset=utf-8" },
        ),
      };
    }
    const published = versioned("/v");
    if (!published) return { response: plain("Published resource not found", 404) };
    let filePath: string;
    try {
      filePath = requireArtifactPath(published.filePath);
    } catch {
      return { response: plain("Published resource not found", 404) };
    }
    const file = this.artifacts.file(grant.artifactId, published.seq, filePath);
    const scope = this.contexts.scope(grant, published.seq, filePath);
    const html =
      frameRequest(request) &&
      (!!file.renderedHash || file.mediaType.split(";")[0] === "text/html");
    if (!html) {
      const response = await artifactResourceResponse(
        this.artifacts,
        request,
        grant.artifactId,
        published.seq,
        filePath,
        { inline: true },
      );
      response.headers.set("vary", "Sec-Fetch-Dest");
      return { scope, response };
    }
    const rendered = !!file.renderedHash;
    const script = this.runtimeScript(scope, rendered ? " data-r3-markdown" : "");
    const etag = `W/"${createHash("sha256")
      .update(
        JSON.stringify([
          HTML_TEMPLATE_REVISION,
          file.renderedHash ?? file.hash,
          script,
          [...previewPolicy(scope)],
        ]),
      )
      .digest("hex")}"`;
    const headers = {
      "cache-control": "private, no-cache",
      "content-type": "text/html; charset=utf-8",
      vary: "Sec-Fetch-Dest",
      etag,
    };
    if (matchesEntityTag(request, etag))
      return { scope, response: new Response(null, { status: 304, headers }) };
    if (request.method === "HEAD") return { scope, response: new Response(null, { headers }) };
    const template = await this.templates.get(
      `${rendered ? "rendered" : "html"}:${file.renderedHash ?? file.hash}`,
      () => this.artifacts.resource(grant.artifactId, published.seq, filePath, rendered).read(),
      rendered ? "last" : "first",
    );
    return {
      scope,
      response: new Response(new Blob([template.before, script, template.after]), { headers }),
    };
  }
}
