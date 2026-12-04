import { createHash, randomBytes } from "node:crypto";
import { ArtifactError, requireArtifactPath } from "../shared/artifact-validation.ts";
import {
  type ArtifactPreviewContext,
  type ArtifactPreviewNetwork,
  artifactMediaKind,
} from "../shared/artifacts.ts";
import type { ArtifactStore } from "./artifact-store.ts";
import { artifactHostPattern } from "./config.ts";

const TICKET_TTL = 60 * 1000;
const GRANT_TTL = 12 * 60 * 60 * 1000;
const MAX_TICKETS = 512;
const MAX_GRANTS = 512;
export const PREVIEW_COOKIE = "__Host-allgather_artifact";

export interface PreviewOrigins {
  artifactUrl: string;
  applicationOrigin: string;
}
export interface PreviewScope {
  readonly artifactId: string;
  readonly versionSeq: number;
  readonly origin: string;
  readonly applicationOrigin: string;
  readonly entryPath: string;
  readonly presentation: "document" | "media";
  readonly network: "blocked" | "external";
}
interface Ticket {
  artifactId: string;
  versionSeq: number;
  external: boolean;
  origin: string;
  applicationOrigin: string;
  expiresAt: number;
}
export interface PreviewGrant {
  readonly token: string;
  readonly artifactId: string;
  readonly origin: string;
  readonly applicationOrigin: string;
  externalVersion: number | null;
  expiresAt: number;
}

const token = () => randomBytes(32).toString("base64url");
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export const artifactLabel = (artifactId: string) =>
  createHash("sha256").update(artifactId).digest("hex").slice(0, 32);
export function artifactOrigin(artifactUrl: string, artifactId: string): string {
  const { scheme, base, port } = artifactHostPattern(artifactUrl);
  return `${scheme}://${artifactLabel(artifactId)}.${base}${port ? `:${port}` : ""}`;
}
export function loopbackArtifactUrl(applicationOrigin: string): string {
  const url = new URL(applicationOrigin);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    throw new ArtifactError("Artifact previews need a configured artifact URL");
  return `http://*.artifact.localhost${url.port ? `:${url.port}` : ""}`;
}
export const previewFileUrl = (scope: Pick<PreviewScope, "origin" | "versionSeq">, path: string) =>
  `${scope.origin}/v/${scope.versionSeq}/${encodePath(requireArtifactPath(path))}`;

function cookieToken(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === PREVIEW_COOKIE) return value.join("=") || null;
  }
  return null;
}
function requestHost(request: Request): string {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (/[\s\\/@?#]/.test(host)) throw new ArtifactError("Preview unavailable", 404);
  return host.toLowerCase();
}

export class PreviewContexts {
  private readonly tickets = new Map<string, Ticket>();
  private readonly grants = new Map<string, PreviewGrant>();
  private origins: PreviewOrigins | null = null;
  constructor(
    private readonly artifacts: ArtifactStore,
    private readonly now: () => number = Date.now,
  ) {}

  configure(origins: PreviewOrigins): void {
    artifactHostPattern(origins.artifactUrl);
    this.origins = origins;
    this.close();
  }

  create(
    artifactId: string,
    versionSeq: number,
    path: string,
    applicationOrigin: string,
    network: unknown = "blocked",
  ): ArtifactPreviewContext {
    if (network !== "blocked" && network !== "compatible" && network !== "external")
      throw new ArtifactError("Preview network must be blocked, compatible, or external");
    const origins = this.origins ?? {
      artifactUrl: loopbackArtifactUrl(applicationOrigin),
      applicationOrigin,
    };
    if (origins.applicationOrigin !== applicationOrigin)
      throw new ArtifactError("Previews open only from the configured application origin", 403);
    const version = this.artifacts.version(artifactId, versionSeq);
    if (network === "external" && version.kind !== "html")
      throw new ArtifactError("Only HTML artifacts can allow external connections");
    if (version.kind === "diff")
      throw new ArtifactError("Diff publications have no rendered preview");
    const file = this.artifacts.file(artifactId, versionSeq, requireArtifactPath(path));
    const media = version.kind === "files" && artifactMediaKind(file.mediaType);
    if (!media && !file.renderedHash && file.mediaType.split(";")[0] !== "text/html")
      throw new ArtifactError("This publication has no rendered document at that path");
    this.expire();
    if (this.tickets.size >= MAX_TICKETS)
      throw new ArtifactError("Too many pending preview requests", 429);
    const origin = artifactOrigin(origins.artifactUrl, artifactId);
    const ticket = token();
    this.tickets.set(ticket, {
      artifactId,
      versionSeq,
      external: network === "external",
      origin,
      applicationOrigin,
      expiresAt: this.now() + TICKET_TTL,
    });
    const scope = { origin, versionSeq };
    return {
      id: randomBytes(16).toString("hex"),
      artifactId,
      versionSeq,
      origin,
      resourceRoot: `${origin}/v/${versionSeq}/`,
      documentUrl: media
        ? `${origin}/r3/media/${versionSeq}/${encodePath(path)}`
        : previewFileUrl(scope, path),
      gateUrl: `${origin}/r3/gate/${versionSeq}`,
      enterUrl: `${origin}/r3/enter?ticket=${ticket}&next=`,
      presentation: media ? "media" : "document",
      network: network as ArtifactPreviewNetwork,
    };
  }

  enter(request: Request): { grant: PreviewGrant; next: string; cookie: string } {
    const url = new URL(request.url);
    const ticket = this.tickets.get(url.searchParams.get("ticket") ?? "");
    this.tickets.delete(url.searchParams.get("ticket") ?? "");
    if (!ticket || ticket.expiresAt <= this.now())
      throw new ArtifactError("Preview ticket expired or already used", 401);
    if (requestHost(request) !== new URL(ticket.origin).host)
      throw new ArtifactError("Preview unavailable", 404);
    const next = url.searchParams.get("next") ?? "";
    let target: URL;
    try {
      target = new URL(next, `${ticket.origin}/`);
    } catch {
      throw new ArtifactError("Invalid preview destination");
    }
    if (
      !next.startsWith("/") ||
      target.origin !== ticket.origin ||
      !/^\/(?:v|r3\/gate|r3\/media)\//.test(target.pathname)
    )
      throw new ArtifactError("Invalid preview destination");
    this.artifacts.version(ticket.artifactId, ticket.versionSeq);
    this.expire();
    const held = this.grants.get(cookieToken(request) ?? "");
    let grant =
      held && held.artifactId === ticket.artifactId && held.origin === ticket.origin ? held : null;
    if (!grant) {
      if (this.grants.size >= MAX_GRANTS) {
        const oldest = [...this.grants.values()].sort((a, b) => a.expiresAt - b.expiresAt)[0];
        if (oldest) this.grants.delete(oldest.token);
      }
      grant = {
        token: token(),
        artifactId: ticket.artifactId,
        origin: ticket.origin,
        applicationOrigin: ticket.applicationOrigin,
        externalVersion: null,
        expiresAt: 0,
      };
      this.grants.set(grant.token, grant);
    }
    grant.expiresAt = this.now() + GRANT_TTL;
    grant.externalVersion = ticket.external ? ticket.versionSeq : null;
    return {
      grant,
      next: target.pathname + target.search + target.hash,
      cookie: `${PREVIEW_COOKIE}=${grant.token}; Path=/; Max-Age=${GRANT_TTL / 1000}; Secure; HttpOnly; SameSite=None; Partitioned`,
    };
  }

  forRequest(request: Request): PreviewGrant {
    const grant = this.grants.get(cookieToken(request) ?? "");
    if (!grant || grant.expiresAt <= this.now()) {
      if (grant) this.grants.delete(grant.token);
      throw new ArtifactError("Preview session expired or unavailable", 401);
    }
    if (requestHost(request) !== new URL(grant.origin).host)
      throw new ArtifactError("Preview session expired or unavailable", 401);
    grant.expiresAt = this.now() + GRANT_TTL;
    return grant;
  }

  scope(grant: PreviewGrant, versionSeq: number, entryPath: string, media = false): PreviewScope {
    return {
      artifactId: grant.artifactId,
      versionSeq,
      origin: grant.origin,
      applicationOrigin: grant.applicationOrigin,
      entryPath,
      presentation: media ? "media" : "document",
      network: grant.externalVersion === versionSeq ? "external" : "blocked",
    };
  }

  private expire(): void {
    const now = this.now();
    for (const [id, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(id);
    for (const grant of this.grants.values())
      if (grant.expiresAt <= now) this.grants.delete(grant.token);
  }
  revokeArtifact(id: string): void {
    for (const [key, ticket] of this.tickets)
      if (ticket.artifactId === id) this.tickets.delete(key);
    for (const grant of this.grants.values())
      if (grant.artifactId === id) this.grants.delete(grant.token);
  }
  close(): void {
    this.tickets.clear();
    this.grants.clear();
  }
}

export function previewPolicy(
  scope: Pick<PreviewScope, "origin" | "applicationOrigin" | "network">,
): Headers {
  const external = scope.network === "external";
  const resources = external ? "'self' http: https:" : "'self'";
  const headers = new Headers({
    "Content-Security-Policy": [
      "default-src 'none'",
      `script-src ${resources} 'unsafe-inline' 'unsafe-eval' blob: data:`,
      `style-src ${resources} 'unsafe-inline'`,
      `img-src ${resources} blob: data:`,
      `font-src ${resources} blob: data:`,
      `media-src ${resources} blob: data:`,
      `connect-src 'self'${external ? " http: https: ws: wss:" : ""}`,
      "worker-src 'self' blob:",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'none'",
      `frame-ancestors ${scope.applicationOrigin}`,
      "sandbox allow-scripts allow-same-origin allow-downloads allow-forms",
      ...(external ? [] : ["webrtc 'block'"]),
    ].join("; "),
    "Permissions-Policy": "camera=(), microphone=(), display-capture=()",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Origin-Agent-Cluster": "?1",
    "X-DNS-Prefetch-Control": "off",
  });
  if (!external)
    headers.set(
      "Connection-Allowlist",
      `("${scope.origin}/v/*" "${scope.origin}/r3/*" "${scope.origin}/allgather/*"); webrtc=block; redirects=block`,
    );
  return headers;
}
