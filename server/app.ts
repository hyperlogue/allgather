import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { AppError, can, operationName, operations, VERSION } from "../shared/contracts.ts";
import { documentIdPattern, docViewerPath } from "../shared/library.ts";
import { type LiveChange, type LiveTopic, liveChangeTopicLimit } from "../shared/live-topics.ts";
import { TOWER_HEALTH_MAX_BYTES, towerHealthSchema } from "../shared/tower-health.ts";
import {
  nativeSessionIdPattern,
  TRANSCRIPT_CHUNK_DECODED_MAX_BYTES,
  TRANSCRIPT_CHUNK_MAX_BYTES,
  TRANSCRIPT_STATUS_MAX_SESSIONS,
  transcriptHarnesses,
} from "../shared/transcript-files.ts";
import { approvalWait } from "./approvals.ts";
import type { Auth } from "./auth.ts";
import { hashBytes } from "./blobs.ts";
import { CliLogins } from "./cli-login.ts";
import { CliPairings } from "./cli-pairing.ts";
import { ClientAccess } from "./client-access.ts";
import { docApi } from "./doc-api.ts";
import { mcpResponse } from "./mcp.ts";
import { McpPairings, pairingHtml } from "./mcp-pairing.ts";
import { isPublicRoute, listenerRejection } from "./network.ts";
import { loopbackDocUrl } from "./preview-contexts.ts";
import { RateLimits } from "./rate-limits.ts";
import { TowerEnrollment } from "./tower-enrollment.ts";
import type { Workspace } from "./workspace.ts";

export type UpdateListener = (topics: readonly LiveTopic[] | null) => void;
export class Updates {
  private listeners = new Set<UpdateListener>();
  emit(topics: readonly LiveTopic[] | null = null) {
    for (const listener of this.listeners) listener(topics);
  }
  subscribe(listener: UpdateListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
export const liveChangeDelayMs = 250;
const liveKeepaliveMs = 15000;
const applicationPolicy = (ancestors: string, docs: string) =>
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'self' ${docs}; media-src 'self' blob:; frame-ancestors ${ancestors}; object-src 'none'; base-uri 'none'`;
const securityHeaders = (path: string, docs: string): Record<string, string> => ({
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": applicationPolicy("'none'", docs),
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  ...(path.startsWith("/oauth/") ? {} : { "Cross-Origin-Opener-Policy": "same-origin" }),
});
export function healthResponse(docs: string) {
  return Response.json(
    { ok: true, version: VERSION },
    { headers: securityHeaders("/health", docs) },
  );
}
export function createApp(
  workspace: Workspace,
  auth: Auth,
  updates: Updates,
  options: {
    assets?: (r: Request) => Response | Promise<Response>;
    backup?: () => ReadableStream<Uint8Array>;
    peer?: (r: Request) => string;
    surface?: "private" | "public";
    docUrl?: () => string;
  } = {},
) {
  const app = new Hono();
  const docFrames = () => {
    try {
      return (options.docUrl ?? (() => loopbackDocUrl(auth.baseUrl)))();
    } catch {
      return "";
    }
  };
  const enrollment = new TowerEnrollment(workspace, auth.baseUrl);
  const pairings = new McpPairings(workspace.db, auth);
  const cliPairings = new CliPairings(workspace.db, auth);
  const cliLogins = new CliLogins(workspace, auth.baseUrl, cliPairings, enrollment);
  const clientAccess = new ClientAccess(workspace.db, auth);
  const surface = options.surface ?? "private";
  const originUrl = surface === "public" ? auth.mcpBaseUrl : auth.baseUrl;
  const rates = new RateLimits();
  const renewals = new WeakMap<Request, string>();
  app.use("*", async (c, next) => {
    await next();
    const defaults = securityHeaders(c.req.path, docFrames());
    const missing = Object.entries(defaults).filter(([name]) => !c.res.headers.has(name));
    const renewed = renewals.get(c.req.raw);
    const renewal =
      renewed &&
      !c.res.headers
        .getSetCookie()
        .some((cookie) => cookie.startsWith(renewed.slice(0, renewed.indexOf("=") + 1)))
        ? renewed
        : null;
    if (!missing.length && !renewal) return;
    const headers = new Headers(c.res.headers);
    for (const [name, value] of missing) headers.set(name, value);
    if (renewal) headers.append("Set-Cookie", renewal);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  });
  app.use("*", async (c, next) => {
    if (surface === "public" && !isPublicRoute(c.req.raw)) return c.text("Not found", 404);
    const rejected = listenerRejection(c.req.raw, originUrl, surface);
    if (rejected) return rejected;
    const origin = c.req.header("origin");
    if (origin && origin !== originUrl)
      throw new AppError("forbidden_origin", "Origin is not allowed", 403);
    if (
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      c.req.header("cookie") &&
      !origin &&
      !c.req.header("authorization")
    )
      throw new AppError("origin_required", "Cookie mutations need the application origin", 403);
    const site = c.req.header("sec-fetch-site");
    if (
      c.req.header("cookie") &&
      (site === "cross-site" || site === "same-site") &&
      !(
        ["GET", "HEAD"].includes(c.req.method) &&
        c.req.header("sec-fetch-mode") === "navigate" &&
        c.req.header("sec-fetch-dest") === "document"
      )
    )
      throw new AppError("forbidden_site", "Requests from other sites are not allowed", 403);
    if (
      surface === "private" &&
      c.req.path !== "/api/logout" &&
      !c.req.path.startsWith("/api/passkeys")
    ) {
      const renewed = auth.browser.renew(c.req.raw);
      if (renewed) renewals.set(c.req.raw, renewed);
    }
    await next();
  });
  app.use("*", async (c, next) => {
    const publication =
      c.req.path === "/api/operations/docs_publish" ||
      (/^\/api\/docs\/[^/]+\/versions$/.test(c.req.path) && c.req.method === "POST");
    if (publication) {
      const p = auth.principal(c.req.raw);
      if (!p || !can(p, operations.docs_publish.scope))
        throw new AppError("forbidden", "Doc write access required", 403);
    }
    const small =
      c.req.path.startsWith("/oauth/") ||
      c.req.path.startsWith("/api/passkeys") ||
      c.req.path.startsWith("/api/cli/pairings") ||
      c.req.path.startsWith("/api/cli/logins") ||
      c.req.path.startsWith("/api/tower/enrollments") ||
      c.req.path.startsWith("/api/tower/invitations") ||
      (c.req.path === "/mcp" && !auth.principal(c.req.raw, true));
    return bodyLimit({
      maxSize: small ? 16 * 1024 : (publication ? 192 : 32) * 1024 * 1024,
      onError: (c) =>
        c.json({ error: { code: "too_large", message: "Request exceeds the upload limit" } }, 413),
    })(c, next);
  });
  const rate = (key: string, maximum: number) => rates.take(key, maximum);
  app.onError((error, c) => {
    if (error instanceof AppError) {
      if (error.code === "slow_down") c.header("Retry-After", "5");
      if (error.code === "rate_limited")
        c.header("Retry-After", String((error.details as { retry_after: number }).retry_after));
      return c.json(
        { error: { code: error.code, message: error.message, details: error.details } },
        error.status as 400,
      );
    }
    if (error instanceof SyntaxError)
      return c.json({ error: { code: "invalid_json", message: "Invalid request body" } }, 400);
    const oauth = error as Error & { code?: number; name?: string };
    if (typeof oauth.code === "number" && oauth.code >= 400 && oauth.code < 500)
      return c.json({ error: oauth.name, error_description: oauth.message }, oauth.code as 400);
    console.error("Request failed", error.name, error.message);
    return c.json({ error: { code: "internal_error", message: "Internal server error" } }, 500);
  });
  app.get("/health", () => healthResponse(docFrames()));
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(auth.metadata()));
  app.get("/.well-known/oauth-protected-resource/mcp", (c) => c.json(auth.resourceMetadata()));
  app.get("/.well-known/oauth-protected-resource", (c) => c.json(auth.resourceMetadata()));
  const passkeyRequest = (c: Context) => {
    if (c.req.header("origin") !== auth.baseUrl)
      throw new AppError("forbidden_origin", "Use the Allgather sign-in page", 403);
    rate(`passkey:${c.req.path}:${options.peer?.(c.req.raw) ?? "local"}`, 20);
  };
  app.post("/api/passkeys/register/options", async (c) => {
    passkeyRequest(c);
    const body = await c.req.json();
    const result = await auth.browser.registrationOptions(c.req.raw, body?.token);
    c.header("Set-Cookie", result.cookie);
    return c.json(result.options);
  });
  app.post("/api/passkeys/register/verify", async (c) => {
    passkeyRequest(c);
    const body = await c.req.json();
    c.header("Set-Cookie", await auth.browser.register(c.req.raw, body?.response));
    return c.json({ authenticated: true });
  });
  app.post("/api/passkeys/authenticate/options", async (c) => {
    passkeyRequest(c);
    const result = await auth.browser.authenticationOptions(c.req.raw);
    c.header("Set-Cookie", result.cookie);
    return c.json(result.options);
  });
  app.post("/api/passkeys/authenticate/verify", async (c) => {
    passkeyRequest(c);
    const body = await c.req.json();
    c.header("Set-Cookie", await auth.browser.authenticate(c.req.raw, body?.response));
    return c.json({ authenticated: true });
  });
  app.post("/api/tower/assets", async (c) => {
    const authorization = c.req.header("authorization"),
      token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "",
      credential = workspace.executions.authenticate(token);
    if (!credential) throw new AppError("unauthorized", "Machine authentication required", 401);
    const b = await c.req.json();
    if (
      typeof b.runtime_id !== "string" ||
      typeof b.generation !== "string" ||
      typeof b.data !== "string" ||
      typeof b.media_type !== "string" ||
      b.data.length > 28000000 ||
      !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(b.media_type) ||
      (b.name !== undefined && (typeof b.name !== "string" || b.name.length > 300))
    )
      throw new AppError("invalid_asset", "Invalid session asset");
    const r = workspace.one<{ id: string; session_id: string; protocol: string }>(
      "SELECT id,session_id,protocol FROM session_runtimes WHERE id=? AND machine_id=? AND generation=?",
      b.runtime_id,
      credential.machine_id,
      b.generation,
    );
    if (!r || !workspace.blobs)
      throw new AppError("forbidden", "Asset execution is not owned by this machine", 403);
    if (r.protocol === "terminal")
      throw new AppError("unsupported_control", "Terminal output and assets stay on Tower", 409);
    const bytes = Buffer.from(b.data, "base64");
    if (bytes.length > 20 * 1024 * 1024 || bytes.toString("base64") !== b.data)
      throw new AppError("invalid_asset", "Use canonical base64 for an asset up to 20 MiB");
    const knownSource = workspace.one<{ id: string }>(
      "SELECT id FROM transcript_sources WHERE session_id=? AND kind='acp_stream' AND source_key=?",
      r.session_id,
      b.generation,
    );
    if (knownSource)
      workspace.executions.assetIdentity(
        r.session_id,
        knownSource.id,
        hashBytes(bytes),
        b.media_type,
        b.name ?? null,
      );
    const asset = await workspace.blobs.publishing(async () => {
      const blob = await workspace.blobs!.put(bytes);
      return workspace.db
        .transaction(() => {
          if (!workspace.executions.authenticate(token))
            throw new AppError("unauthorized", "Machine access revoked", 401);
          const source = workspace.executions.source(
            r.session_id,
            r.id,
            "acp_stream",
            b.generation,
            "tower-session.v1",
            "unknown",
          );
          return workspace.executions.attachAsset(
            r.session_id,
            source,
            blob,
            b.media_type,
            b.name ?? null,
          );
        })
        .immediate();
    });
    return c.json(asset);
  });
  app.post("/api/tower/enrollments", async (c) => {
    rate(`enroll:${options.peer?.(c.req.raw) ?? "local"}`, 10);
    const result = enrollment.create(await c.req.json());
    workspace.onChange("access", "machines");
    return c.json(result, 201);
  });
  const bearerToken = (r: Request) => {
    const authorization = r.headers.get("authorization");
    return authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  };
  app.post("/api/tower/enrollments/:id/confirm", async (c) => {
    const result = enrollment.confirm(
      c.req.param("id"),
      bearerToken(c.req.raw),
      await c.req.json(),
    );
    workspace.onChange("access", "machines");
    return c.json(result);
  });
  const browserOwner = (r: Request) => {
    const p = auth.principal(r);
    if (!p || p.inlet !== "browser" || p.kind !== "owner")
      throw new AppError("forbidden", "Sign in as the owner in this browser", 403);
    return p;
  };
  app.get("/api/approvals", (c) => {
    browserOwner(c.req.raw);
    return c.json(workspace.approvals.ownerList());
  });
  app.get("/api/approvals/:id", (c) => {
    browserOwner(c.req.raw);
    return c.json(workspace.approvals.ownerGet(c.req.param("id")));
  });
  app.post("/api/approvals/:id/decision", async (c) => {
    const p = browserOwner(c.req.raw),
      body = await c.req.json();
    if (
      !body ||
      !["approve", "deny"].includes(body.decision) ||
      !Number.isSafeInteger(body.expected_revision)
    )
      throw new AppError("invalid_input", "Provide decision and expected_revision");
    return c.json(
      workspace.approvals.decide(c.req.param("id"), body.decision, body.expected_revision, p),
    );
  });
  app.get("/api/tower/enrollments/:id", (c) => {
    browserOwner(c.req.raw);
    return c.json(enrollment.info(c.req.param("id")));
  });
  app.get("/api/tower/invitations", (c) => c.json(enrollment.invitations(browserOwner(c.req.raw))));
  app.post("/api/tower/invitations", async (c) => {
    const owner = browserOwner(c.req.raw),
      result = enrollment.invite(await c.req.json(), owner);
    workspace.onChange("access", "machines");
    return c.json(result, 201);
  });
  app.post("/api/tower/invitations/:id/revoke", (c) => {
    const result = enrollment.revokeInvitation(c.req.param("id"), browserOwner(c.req.raw));
    workspace.onChange("access", "machines");
    return c.json(result);
  });
  const decodeCwd = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      throw new AppError("invalid_transcript_upload", "Invalid source metadata");
    }
  };
  const connectedMachine = (c: Context) => {
    const authorization = c.req.header("authorization"),
      credential = workspace.executions.authenticate(
        authorization?.startsWith("Bearer ") ? authorization.slice(7) : "",
      );
    if (!credential) throw new AppError("unauthorized", "Machine authentication required", 401);
    if (!(JSON.parse(credential.scopes) as string[]).includes("read"))
      throw new AppError("forbidden", "This request requires read access", 403);
    if (
      !workspace.one(
        "SELECT 1 FROM machines WHERE id=? AND connected=1 AND active_credential_id=?",
        credential.machine_id,
        credential.id,
      )
    )
      throw new AppError("machine_offline", "Connect this machine first", 409);
    return credential.machine_id;
  };
  const transcriptMachine = (c: Context) => {
    const machineId = connectedMachine(c);
    if (!workspace.mirror)
      throw new AppError("unavailable", "Transcript storage is not configured", 503);
    if (!transcriptHarnesses.includes(c.req.param("harness") ?? ""))
      throw new AppError(
        "unsupported_harness",
        "Transcript sync is not enabled for this harness",
        404,
      );
    rate(`transcripts:${machineId}`, 1200);
    return machineId;
  };
  app.put("/api/tower/health", async (c) => {
    const machineId = connectedMachine(c);
    rate(`health:${machineId}`, 60);
    const body = await c.req.text();
    if (body.length > TOWER_HEALTH_MAX_BYTES)
      throw new AppError("too_large", "Health reports are limited to 64 KiB", 413);
    let parsed: ReturnType<typeof towerHealthSchema.safeParse>;
    try {
      parsed = towerHealthSchema.safeParse(JSON.parse(body));
    } catch {
      throw new AppError("invalid_health", "Send a JSON health report");
    }
    if (!parsed.success)
      throw new AppError("invalid_health", "Invalid health report", 400, parsed.error.flatten());
    const { reported_at: _reported, ...report } = parsed.data,
      known = workspace.one<{ report: string }>(
        "SELECT report FROM machine_health WHERE machine_id=?",
        machineId,
      ),
      next = JSON.stringify(report);
    workspace.run(
      "INSERT INTO machine_health VALUES(?,?,?) ON CONFLICT(machine_id) DO UPDATE SET report=excluded.report,received_at=excluded.received_at",
      machineId,
      next,
      workspace.now(),
    );
    if (known?.report !== next) workspace.onChange("machines");
    return c.json({ accepted: true });
  });
  const transcriptStatus = (c: Context, sessions: unknown) => {
    const machineId = transcriptMachine(c);
    if (
      !Array.isArray(sessions) ||
      !sessions.length ||
      sessions.length > TRANSCRIPT_STATUS_MAX_SESSIONS ||
      new Set(sessions).size !== sessions.length ||
      sessions.some(
        (session) => typeof session !== "string" || !nativeSessionIdPattern.test(session),
      )
    )
      throw new AppError("invalid_sessions", "Name 1 to 200 distinct native session IDs");
    return c.json(workspace.mirror!.status(machineId, c.req.param("harness") ?? "", sessions));
  };
  app.get("/api/tower/transcripts/:harness", (c) =>
    transcriptStatus(c, c.req.queries("session") ?? []),
  );
  app.post("/api/tower/transcripts/:harness/status", async (c) =>
    transcriptStatus(
      c,
      ((await c.req.json().catch(() => null)) as { sessions?: unknown } | null)?.sessions,
    ),
  );
  app.put("/api/tower/transcripts/:harness/:path{.+}", async (c) => {
    const machineId = transcriptMachine(c),
      number = (value: string | undefined, digits: number) =>
        value !== undefined && new RegExp(`^\\d{1,${digits}}$`).test(value) ? Number(value) : null,
      replace = c.req.query("replace") === "1",
      offset = number(c.req.query("offset"), 15),
      generation = number(c.req.query("generation") ?? "0", 9),
      mtime = c.req.header("x-source-mtime"),
      cwd = c.req.header("x-session-cwd");
    if (replace === (offset !== null) || generation === null)
      throw new AppError("invalid_transcript_upload", "Give generation and offset, or replace=1");
    if ((mtime !== undefined && number(mtime, 15) === null) || (cwd && cwd.length > 12288))
      throw new AppError("invalid_transcript_upload", "Invalid source metadata");
    let bytes: Uint8Array = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > TRANSCRIPT_CHUNK_MAX_BYTES)
      throw new AppError("too_large", "Transcript chunks are limited to 8 MiB", 413);
    const encoding = c.req.header("content-encoding");
    if (encoding === "zstd")
      bytes = await promisify(zstdDecompress)(bytes, {
        maxOutputLength: TRANSCRIPT_CHUNK_DECODED_MAX_BYTES,
      }).catch(() => {
        throw new AppError("invalid_encoding", "Send a zstd frame of at most 16 MiB decoded");
      });
    else if (encoding && encoding !== "identity")
      throw new AppError("invalid_encoding", "Unsupported content encoding", 415);
    return c.json(
      await workspace.mirror!.upload({
        machineId,
        harness: c.req.param("harness"),
        path: c.req.param("path"),
        generation,
        offset: replace ? null : offset,
        bytes,
        sourceMtime: mtime === undefined ? null : Number(mtime),
        cwd: cwd ? decodeCwd(cwd) : null,
      }),
    );
  });
  app.get("/api/tower/assets/:id", async (c) => {
    const authorization = c.req.header("authorization"),
      credential = workspace.executions.authenticate(
        authorization?.startsWith("Bearer ") ? authorization.slice(7) : "",
      );
    if (!credential) throw new AppError("unauthorized", "Machine authentication required", 401);
    const runtimeId = c.req.query("runtime_id"),
      generation = c.req.query("generation");
    if (!runtimeId || !generation)
      throw new AppError("runtime_required", "Asset reads require runtime_id and generation");
    const asset = workspace.one<{ blob_hash: string; media_type: string }>(
      "SELECT a.* FROM session_assets a JOIN session_runtimes r ON r.session_id=a.session_id LEFT JOIN transcript_sources s ON s.id=a.source_id WHERE a.id=? AND r.machine_id=? AND r.id=? AND r.generation=? AND r.fenced=0 AND r.state NOT IN ('ended','error') AND (a.source_id IS NULL OR (s.runtime_id=r.id AND s.source_key=r.generation))",
      c.req.param("id"),
      credential.machine_id,
      runtimeId,
      generation,
    );
    if (!asset || !workspace.blobs)
      throw new AppError("not_found", "Asset not available to this execution", 404);
    return new Response(new Uint8Array(await workspace.blobs.read(asset.blob_hash)), {
      headers: {
        "content-type": asset.media_type,
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
      },
    });
  });
  app.get("/api/tower/credentials", (c) => {
    browserOwner(c.req.raw);
    return c.json(
      workspace.all(
        "SELECT id,machine_id,label,created_at,revoked_at FROM tower_credentials ORDER BY created_at DESC",
      ),
    );
  });
  app.post("/api/tower/credentials/:id/revoke", (c) => {
    browserOwner(c.req.raw);
    workspace.executions.revokeCredential(c.req.param("id"));
    workspace.onChange("access", "machines");
    return c.json({ revoked: true });
  });
  app.get("/api/passkeys", (c) => {
    browserOwner(c.req.raw);
    return c.json(auth.browser.list());
  });
  app.post("/api/passkeys/:id/revoke", (c) => {
    browserOwner(c.req.raw);
    auth.browser.revoke(c.req.param("id"));
    return c.json({ revoked: true });
  });
  app.post("/api/logout", (c) => {
    browserOwner(c.req.raw);
    c.header("Set-Cookie", auth.browser.signOut(c.req.raw));
    workspace.docs?.previews.close();
    return c.json({ ok: true });
  });
  app.get("/api/boot", (c) => {
    const p = auth.principal(c.req.raw);
    return c.json({ needsAuth: !p, token: null, loginRequired: true }, p ? 200 : 401);
  });
  app.get("/api/session", (c) =>
    c.json({
      authenticated: !!auth.principal(c.req.raw),
      version: VERSION,
      owner_url: auth.baseUrl,
      mcp_url: auth.resource,
    }),
  );
  app.post("/api/operations/:operation", async (c) => {
    const principal = auth.principal(c.req.raw);
    if (!principal)
      throw new AppError("unauthorized", "Sign in or supply a valid CLI credential", 401);
    rate(`api:${principal.id}`, 600);
    return c.json({
      result: await workspace.dispatch(
        operationName(c.req.param("operation")),
        await c.req.json(),
        principal,
        { waitMs: approvalWait(c.req.raw), signal: c.req.raw.signal },
      ),
    });
  });
  app.get("/api/projects/:id/icon", (c) => {
    const principal = auth.principal(c.req.raw);
    if (!principal) throw new AppError("unauthorized", "Sign in to view project icons", 401);
    const project = workspace.execute(
      "projects_get",
      { project_id: c.req.param("id") },
      principal,
    ) as { id: string };
    const icon = workspace.one<{ media_type: string; hash: string; bytes: Uint8Array }>(
      "SELECT media_type,hash,bytes FROM project_icons WHERE project_id=?",
      project.id,
    );
    if (!icon) throw new AppError("not_found", "Project has no custom icon", 404);
    c.header("Cache-Control", "private, no-cache");
    c.header("ETag", `"${icon.hash}"`);
    if (c.req.header("if-none-match") === `"${icon.hash}"`) return c.body(null, 304);
    c.header("Content-Type", icon.media_type);
    return c.body(new Uint8Array(icon.bytes));
  });
  app.get("/api/session-assets/:id", async (c) => {
    const p = auth.principal(c.req.raw);
    if (!p || !can(p, "transcripts:read"))
      throw new AppError("forbidden", "Transcript read access required", 403);
    const asset = workspace.one<{
      session_id: string;
      blob_hash: string;
      media_type: string;
      name: string | null;
    }>("SELECT * FROM session_assets WHERE id=?", c.req.param("id"));
    if (!asset || !workspace.blobs) throw new AppError("not_found", "Asset not found", 404);
    workspace.access.run(p, () =>
      workspace.access.require(workspace.access.session(asset.session_id)),
    );
    const bytes = await workspace.blobs.read(asset.blob_hash);
    const inline =
      /^(image\/(png|jpeg|gif|webp)|audio\/(mpeg|wav|ogg|webm)|video\/(mp4|webm))$/.test(
        asset.media_type,
      );
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": asset.media_type,
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(asset.name ?? "session-asset")}`,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=3600",
      },
    });
  });
  app.get("/api/events", (c) => {
    browserOwner(c.req.raw);
    return streamSSE(c, async (stream) => {
      const pending = new Set<LiveTopic>();
      let everything = false,
        wake: () => void = () => {},
        done = false;
      const changed = () => everything || pending.size > 0;
      const unsubscribe = updates.subscribe((topics) => {
        if (topics) for (const topic of topics) pending.add(topic);
        else everything = true;
        wake();
      });
      stream.onAbort(() => {
        done = true;
        wake();
      });
      try {
        await stream.writeSSE({ event: "ready", data: "{}" });
        while (!done) {
          if (!changed())
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, liveKeepaliveMs);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            });
          if (done || auth.principal(c.req.raw)?.inlet !== "browser") break;
          if (!changed()) {
            await stream.write(": keepalive\n\n");
            continue;
          }
          await new Promise((resolve) => setTimeout(resolve, liveChangeDelayMs));
          if (done) break;
          const change: LiveChange =
            everything || pending.size > liveChangeTopicLimit
              ? { all: true }
              : { topics: [...pending] };
          pending.clear();
          everything = false;
          await stream.writeSSE({ event: "change", data: JSON.stringify(change) });
        }
      } finally {
        unsubscribe();
      }
    });
  });
  app.post("/oauth/register", async (c) => {
    rate(`register:${options.peer?.(c.req.raw) ?? "local"}`, 10);
    const body = await c.req.json();
    return c.json(pairings.register(body), 201);
  });
  const pairingRate = (r: Request) => {
    rate("mcp-authorize", 30);
    rate(`mcp-authorize:${options.peer?.(r) ?? "local"}`, 10);
  };
  const pairingPage = (c: Context, page: ReturnType<McpPairings["start"]>) => {
    if (page.redirect) return c.redirect(page.redirect, 303);
    c.header("Referrer-Policy", "same-origin");
    return c.html(pairingHtml(page), page.status as 200);
  };
  app.get("/oauth/authorize", (c) => {
    pairingRate(c.req.raw);
    return pairingPage(c, pairings.start(c.req.query()));
  });
  app.post("/oauth/authorize", async (c) => {
    pairingRate(c.req.raw);
    if (c.req.header("origin") !== originUrl)
      throw new AppError("origin_required", "Submit the pairing form from this page", 403);
    const body = Object.fromEntries(new URLSearchParams(await c.req.text()));
    return pairingPage(c, await pairings.finish(c.req.raw, body));
  });
  app.get("/api/mcp/pairings", (c) => {
    const owner = browserOwner(c.req.raw);
    return c.json({ pairings: pairings.list(owner), ...pairings.options(owner) });
  });
  app.post("/api/mcp/pairings", async (c) => {
    const owner = browserOwner(c.req.raw);
    return c.json(pairings.open(await c.req.json(), owner), 201);
  });
  app.post("/api/mcp/pairings/:id/revoke", (c) =>
    c.json(pairings.revoke(c.req.param("id"), browserOwner(c.req.raw))),
  );
  app.get("/api/cli/pairings", (c) => c.json(cliPairings.list(browserOwner(c.req.raw))));
  app.post("/api/cli/logins", async (c) => {
    rate(`cli-login:${options.peer?.(c.req.raw) ?? "local"}`, 10);
    return c.json(cliLogins.start(await c.req.json()), 201);
  });
  app.post("/api/cli/logins/exchange", async (c) => {
    rate(`cli-exchange:${options.peer?.(c.req.raw) ?? "local"}`, 10);
    const result = cliLogins.exchange(await c.req.json());
    workspace.onChange("access");
    return c.json(result);
  });
  app.get("/api/cli/logins/:id", (c) =>
    c.json(cliLogins.info(c.req.param("id"), browserOwner(c.req.raw))),
  );
  app.post("/api/cli/logins/:id/approve", async (c) => {
    const owner = browserOwner(c.req.raw),
      result = cliLogins.approve(c.req.param("id"), await c.req.json(), owner);
    workspace.onChange("access");
    return c.json(result);
  });
  app.post("/api/cli/logins/:id/deny", (c) =>
    c.json(cliLogins.deny(c.req.param("id"), browserOwner(c.req.raw))),
  );
  app.post("/api/cli/pairings/claim", async (c) => {
    rate(`cli-pair:${options.peer?.(c.req.raw) ?? "local"}`, 10);
    return c.json(cliPairings.claim(await c.req.json()));
  });
  app.post("/api/cli/pairings/:id/confirm", (c) => {
    rate(`cli-confirm:${options.peer?.(c.req.raw) ?? "local"}`, 30);
    return c.json(cliPairings.confirm(c.req.param("id"), bearerToken(c.req.raw)));
  });
  app.post("/api/cli/pairings/:id/revoke", (c) =>
    c.json(cliPairings.revoke(c.req.param("id"), browserOwner(c.req.raw))),
  );
  app.post("/oauth/token", async (c) => {
    rate(`token:${options.peer?.(c.req.raw) ?? "local"}`, 60);
    const body = Object.fromEntries(new URLSearchParams(await c.req.text()));
    if (surface === "public" && body.resource !== auth.resource)
      throw new AppError("invalid_target", "The public endpoint only issues MCP credentials");
    return c.json(await auth.exchange(c.req.raw, body));
  });
  app.post("/oauth/revoke", async (c) => {
    rate(`revoke:${options.peer?.(c.req.raw) ?? "local"}`, 60);
    const token = new URLSearchParams(await c.req.text()).get("token");
    if (token) auth.revokeToken(token);
    workspace.onChange("access");
    return c.json({});
  });
  app.get("/api/clients", (c) => {
    const p = auth.principal(c.req.raw);
    if (!p || !can(p, "admin")) throw new AppError("forbidden", "Owner access required", 403);
    workspace.access.run(p, () => workspace.access.require(workspace.access.global()));
    return c.json(clientAccess.list());
  });
  app.get("/api/clients/:id/grants/:grant", (c) =>
    c.json(
      clientAccess.options(c.req.param("id"), c.req.param("grant"), auth.principal(c.req.raw)),
    ),
  );
  app.post("/api/clients/:id/grants/:grant", async (c) => {
    const p = auth.principal(c.req.raw);
    const result = clientAccess.update(
      c.req.param("id"),
      c.req.param("grant"),
      await c.req.json(),
      p,
    );
    workspace.onChange("access");
    return c.json(result);
  });
  app.post("/api/clients/:id/delete", (c) => {
    const result = clientAccess.remove(c.req.param("id"), auth.principal(c.req.raw));
    workspace.onChange("access");
    return c.json(result);
  });
  app.post("/api/clients/:id/revoke", (c) => {
    const p = auth.principal(c.req.raw);
    if (!p || !can(p, "admin")) throw new AppError("forbidden", "Owner access required", 403);
    workspace.access.run(p, () => workspace.access.require(workspace.access.global()));
    auth.revoke(c.req.param("id"));
    workspace.onChange("access");
    return c.json({ ok: true });
  });
  app.get("/api/backup", async (c) => {
    const p = auth.principal(c.req.raw);
    if (!p || !can(p, "admin")) throw new AppError("forbidden", "Owner access required", 403);
    workspace.access.run(p, () => workspace.access.require(workspace.access.global()));
    if (!options.backup) throw new AppError("unavailable", "Backup is unavailable", 503);
    return new Response(options.backup(), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": "attachment; filename=allgather-backup.zip",
      },
    });
  });
  app.all("/mcp", async (c) => {
    const principal = auth.principal(c.req.raw, true);
    if (!principal) {
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${auth.mcpBaseUrl}/.well-known/oauth-protected-resource/mcp"`,
      );
      return c.json({ error: "unauthorized" }, 401);
    }
    rate(`mcp:${principal.id}`, 300);
    return mcpResponse(c.req.raw, workspace, principal);
  });
  app.route("/", docApi(workspace, auth, updates));
  app.get("/doc/:id", (c) => {
    const url = new URL(c.req.url);
    return c.redirect(`/${encodeURIComponent(c.req.param("id"))}${url.search}`, 301);
  });
  app.on("GET", [docViewerPath, "/:id{doc_[A-Za-z0-9]+}"], async (c, next) => {
    if (c.req.path !== docViewerPath && !documentIdPattern.test(c.req.path.slice(1))) return next();
    if (!auth.principal(c.req.raw)) throw new AppError("unauthorized", "Sign in to Allgather", 401);
    const page = await (options.assets?.(c.req.raw) ?? c.text("Not found", 404));
    const headers = new Headers(page.headers);
    headers.set("X-Frame-Options", "SAMEORIGIN");
    headers.set("Content-Security-Policy", applicationPolicy("'self'", docFrames()));
    return new Response(page.body, { status: page.status, headers });
  });
  app.all("*", (c) => options.assets?.(c.req.raw) ?? c.text("Not found", 404));
  return app;
}
