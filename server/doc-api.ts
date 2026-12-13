import { randomUUID } from "node:crypto";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  AppError,
  can,
  type Operation,
  operatorMetadata,
  type Principal,
  watcherIdentity,
} from "../shared/contracts.ts";
import { buildDocPrompt, commentAttachments } from "../shared/doc-prompt.ts";
import { DocError, requireDocPath, requireSequence } from "../shared/doc-validation.ts";
import type { Auth } from "./auth.ts";
import { docEntityTag, docJson, docJsonResponse } from "./doc-http.ts";
import { docResourceResponse } from "./doc-resources.ts";
import { parseDocSearch } from "./doc-search.ts";
import { docSourceResponse } from "./doc-source.ts";
import { listThemes, themeStyle } from "./highlight.ts";
import { renderStoredPatch, storedPatchContext } from "./patch-content.ts";
import type { Workspace } from "./workspace.ts";

type Input = Record<string, unknown>;
const param = (c: Context, key: string) => {
  const value = c.req.param(key);
  if (!value) throw new AppError("invalid_route", "Missing route parameter");
  return value;
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
export function docApi(
  w: Workspace,
  auth: Auth,
  updates: { subscribe: (listener: () => void) => () => void },
) {
  const api = new Hono(),
    service = w.docs;
  if (!service) return api;
  api.use("/api/*", async (c, next) => {
    const p = auth.principal(c.req.raw);
    if (!p) throw new AppError("unauthorized", "Sign in to Allgather", 401);
    return w.access.run(p, async () => {
      const doc = /^\/api\/docs\/([^/]+)/.exec(c.req.path)?.[1];
      if (doc && doc !== "trash") {
        const id = decodeURIComponent(doc);
        if (p.kind === "owner" && !w.access.doc(id))
          throw new AppError("not_found", "Doc not found", 404);
        w.access.require(w.access.doc(id));
      }
      if (c.req.path === "/api/library-summary") w.access.require(w.access.global());
      if (c.req.path.endsWith("/previews") && p.inlet !== "browser")
        throw new AppError("forbidden", "Interactive previews require the owner browser", 403);
      await next();
    });
  });
  const principal = (c: Context, write = false): Principal => {
    const p = auth.principal(c.req.raw);
    if (!p) throw new AppError("unauthorized", "Sign in to Allgather", 401);
    if (
      !(write
        ? can(p, "docs:publish") ||
          can(p, "docs:contribute") ||
          can(p, "docs:manage") ||
          can(p, "docs:purge")
        : can(p, "docs:read"))
    )
      throw new AppError("forbidden", "Doc access is not granted", 403);
    return p;
  };
  const get = (path: string, handler: (c: Context) => Response | Promise<Response>) =>
    api.get(path, (c) => {
      principal(c);
      return handler(c);
    });
  const body = async (c: Context, limit = 32 * 1024 * 1024) => {
    principal(c, true);
    return (await docJson(c.req.raw, limit)) as Input;
  };
  const metadata = (b: Input) => {
    const actor = b.actor as Input | undefined;
    if (!actor) return {};
    if (actor.role === "human") return { operator_kind: "user" };
    if (actor.role === "agent" && typeof actor.sessionId === "string")
      return { operator_kind: "agent", session_id: actor.sessionId };
    throw new AppError("invalid_actor", "Invalid doc actor");
  };
  const write = async (c: Context, name: Operation, args: Input, b: Input = {}) =>
    w.dispatch(
      name,
      {
        ...metadata(b),
        ...args,
        operation_key:
          typeof b.operationKey === "string"
            ? b.operationKey
            : (c.req.header("x-allgather-operation-key") ?? randomUUID()),
      },
      principal(c, true),
    );
  const seq = (c: Context) => requireSequence(Number(param(c, "seq")));
  api.onError((e) =>
    json(
      { error: e.message, code: e instanceof AppError ? e.code : "doc_error" },
      e instanceof AppError || e instanceof DocError ? e.status : 500,
    ),
  );
  api.post("/api/docs/:id/watch", async (c) => {
    const id = param(c, "id"),
      p = principal(c);
    const parsed = z
      .object({
        ...operatorMetadata,
        ...watcherIdentity,
        timeout_ms: z.number().int().min(0).max(2147483647).default(0),
      })
      .strict()
      .safeParse(await docJson(c.req.raw, 8192));
    if (!parsed.success) throw new AppError("invalid_input", "Invalid watch request", 400);
    const input = parsed.data;
    if (!can(p, "docs:notify"))
      throw new AppError("forbidden", "Watch requires notification access", 403);
    if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
    const { timeout_ms, ...metadata } = input;
    const watch = service.watches.open(id, p, metadata, timeout_ms);
    return streamSSE(c, async (stream) => {
      let denied = false;
      const abort = () => watch.finish({ result: "cancelled" });
      const authorize = () => {
        let allowed = false;
        try {
          const current = auth.principal(c.req.raw);
          allowed = !!(
            current &&
            can(current, "docs:read") &&
            can(current, "docs:notify") &&
            w.access.run(
              current,
              () =>
                (w.access.doc(id) || !w.one("SELECT 1 FROM docs WHERE id=?", id)) &&
                (!metadata.session_id || w.access.session(metadata.session_id)),
            )
          );
        } catch {
          allowed = false;
        }
        if (!allowed) {
          denied = true;
          abort();
        }
      };
      const unsubscribe = updates.subscribe(authorize);
      stream.onAbort(abort);
      c.req.raw.signal.addEventListener("abort", abort, { once: true });
      const heartbeat = setInterval(() => {
        authorize();
        if (!denied) void stream.writeSSE({ event: "heartbeat", data: "{}" }).catch(abort);
      }, 15000);
      try {
        authorize();
        await stream.writeSSE({ event: "ready", data: JSON.stringify(watch.info) });
        const result = await watch.result;
        authorize();
        await stream.writeSSE(
          denied
            ? {
                event: "error",
                data: JSON.stringify({
                  code: "forbidden",
                  message: "Watch access expired or was revoked",
                }),
              }
            : { event: "result", data: JSON.stringify(result) },
        );
      } finally {
        clearInterval(heartbeat);
        unsubscribe();
        c.req.raw.signal.removeEventListener("abort", abort);
        abort();
      }
    });
  });
  get("/api/docs", (c) =>
    json(
      service.store.list({
        state: c.req.query("state") as "active" | "trashed" | undefined,
        kind: c.req.query("kind") as "files" | "html" | "diff" | "page" | undefined,
        tag: c.req.query("tag"),
        tag_prefix: c.req.query("tag_prefix"),
        untagged: c.req.query("untagged") === "true",
        projectId: c.req.query("project"),
      }),
    ),
  );
  get("/api/docs/:id", (c) =>
    docJsonResponse(
      c.req.raw,
      c.req.query("view") === "summary"
        ? service.store.get(param(c, "id"))
        : service.detail(param(c, "id"), principal(c)),
    ),
  );
  get("/api/projects", () => json(service.store.projects()));
  get("/api/themes", () => json(listThemes()));
  get("/api/theme-style", async (c) => json(await themeStyle(c.req.query("theme"))));
  get("/api/search", async (c) =>
    json(await service.search.search(parseDocSearch(new URL(c.req.url).searchParams))),
  );
  get("/api/library-summary", (c) =>
    json(service.usage.stat(c.req.query("window") === "weekly" ? "weekly" : "daily")),
  );
  api.post("/api/gc", async (c) => {
    const b = await body(c);
    return json(await write(c, "docs_gc", { input: b }, b));
  });
  api.post("/api/docs", async (c) => {
    const b = await body(c);
    return json(
      await write(
        c,
        "docs_create",
        {
          kind: b.kind,
          title: b.title,
          project_id: b.projectId,
          meta: b.meta,
          tags: b.tags,
          remote_url: b.remoteUrl,
        },
        b,
      ),
      201,
    );
  });
  api.patch("/api/docs/:id", async (c) => {
    const b = await body(c);
    return json(await write(c, "docs_edit", { doc_id: param(c, "id"), input: b }, b));
  });
  api.post("/api/docs/:id/keep-latest", async (c) => {
    const b = await body(c);
    return json(
      await write(
        c,
        "docs_keep_latest",
        {
          doc_id: param(c, "id"),
          expected_seq: b.expectedSeq,
          expected_revision: b.expectedRevision,
          snapshot_current: b.snapshotCurrent,
          comment: b.comment,
        },
        b,
      ),
    );
  });
  api.delete("/api/docs/:id", async (c) =>
    json(await write(c, "docs_delete", { doc_id: param(c, "id") })),
  );
  api.post("/api/docs/:id/versions", async (c) => {
    const b = await body(c, 192 * 1024 * 1024);
    return json(
      await write(
        c,
        "docs_publish",
        {
          doc_id: param(c, "id"),
          expected_seq: b.expectedSeq,
          content: b.content,
          label: b.label,
          summary: b.summary,
          provenance: b.provenance,
          listen: b.listen,
        },
        { ...b, operationKey: b.publicationKey },
      ),
      201,
    );
  });
  get("/api/docs/:id/versions", (c) => json(service.store.versions(param(c, "id"))));
  get("/api/docs/:id/versions/:seq", (c) => json(service.store.version(param(c, "id"), seq(c))));
  get("/api/docs/:id/versions/:seq/files", (c) => {
    const id = param(c, "id"),
      version = service.store.version(id, seq(c));
    if (version.kind === "diff") throw new DocError("Diff versions contain a patch, not files");
    return docJsonResponse(
      c.req.raw,
      () => service.store.files(id, version.seq),
      docEntityTag("files", 1, id, version.seq, version.publishedAt, version.contentHash),
    );
  });
  get("/api/docs/:id/versions/:seq/source", (c) =>
    docSourceResponse(
      service.store,
      c.req.raw,
      param(c, "id"),
      seq(c),
      requireDocPath(c.req.query("path")),
      c.req.query("theme"),
    ),
  );
  get("/api/docs/:id/versions/:seq/resource", (c) =>
    docResourceResponse(
      service.store,
      c.req.raw,
      param(c, "id"),
      seq(c),
      requireDocPath(c.req.query("path")),
    ),
  );
  get(
    "/api/docs/:id/versions/:seq/patch",
    (c) =>
      new Response(service.store.patch(param(c, "id"), seq(c)), {
        headers: {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="publication.patch"',
          "content-security-policy": "sandbox; default-src 'none'",
        },
      }),
  );
  const diffResponse = (c: Context, range?: { path: string; start: number; end: number }) => {
    const id = param(c, "id"),
      version = service.store.version(id, seq(c)),
      theme = c.req.query("theme");
    if (version.kind !== "diff") throw new DocError("Only diff versions contain patches");
    const etag = docEntityTag("diff", 1, id, version.seq, version.contentHash, theme, range);
    return docJsonResponse(
      c.req.raw,
      async () => {
        const patch = service.store.patch(id, version.seq);
        if (!range) return renderStoredPatch(patch, theme);
        const lines = await storedPatchContext(patch, range.path, range.start, range.end, theme);
        if (!lines) throw new DocError("Captured context not found", 404);
        return { path: range.path, lines };
      },
      range && c.req.header("if-none-match") === "*" ? undefined : etag,
    );
  };
  get("/api/docs/:id/versions/:seq/diff", (c) => diffResponse(c));
  get("/api/docs/:id/versions/:seq/diff-context", (c) =>
    diffResponse(c, {
      path: requireDocPath(c.req.query("path")),
      start: requireSequence(Number(c.req.query("start"))),
      end: requireSequence(Number(c.req.query("end"))),
    }),
  );
  api.post("/api/docs/:id/versions/:seq/previews", async (c) => {
    principal(c);
    const b = await docJson(c.req.raw, 4096);
    return json(
      service.previews.create(
        param(c, "id"),
        seq(c),
        requireDocPath(b.path),
        auth.baseUrl,
        b.network,
      ),
      201,
    );
  });
  get("/api/docs/:id/attachments/:image", async (c) => {
    const { attachment, bytes } = await service.store.attachments.read(
      param(c, "id"),
      param(c, "image"),
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        "content-type": attachment.mediaType,
        "content-length": String(bytes.length),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
      },
    });
  });
  get("/api/docs/:id/threads", (c) =>
    docJsonResponse(c.req.raw, service.conversations.list(param(c, "id"))),
  );
  get("/api/threads/:id", (c) => json(service.conversations.get(param(c, "id"))));
  get("/api/threads/:id/source", async (c) =>
    json(await service.conversations.source(param(c, "id"))),
  );
  get("/api/threads/:id/anchor-resolution", async (c) =>
    json(
      await service.conversations.anchors.resolve(
        param(c, "id"),
        requireSequence(Number(c.req.query("version"))),
      ),
    ),
  );
  api.post("/api/docs/:id/threads", async (c) => {
    const b = await body(c);
    return json(await write(c, "doc_threads_add", { doc_id: param(c, "id"), input: b }, b), 201);
  });
  api.patch("/api/threads/:id", async (c) => {
    const b = await body(c);
    return json(await write(c, "doc_threads_edit", { thread_id: param(c, "id"), input: b }, b));
  });
  api.delete("/api/threads/:id", async (c) => {
    const b = await body(c);
    return json(await write(c, "doc_threads_delete", { thread_id: param(c, "id") }, b));
  });
  api.post("/api/threads/:id/comments", async (c) => {
    const b = await body(c);
    return json(
      await write(c, "doc_comments_add", { thread_id: param(c, "id"), input: b }, b),
      201,
    );
  });
  get("/api/comments/:id", (c) => json(service.conversations.comment(param(c, "id"))));
  api.patch("/api/comments/:id", async (c) => {
    const b = await body(c);
    return json(await write(c, "doc_comments_edit", { comment_id: param(c, "id"), input: b }, b));
  });
  api.post("/api/docs/:id/thread-anchors", async (c) => {
    const b = await body(c);
    return json(await write(c, "doc_threads_reanchor", { doc_id: param(c, "id"), input: b }, b));
  });
  get("/api/docs/:id/comments/pending", (c) => {
    const id = param(c, "id"),
      s = service.conversations.snapshot(id, c.req.query("threads")?.split(","));
    return json({
      ...s,
      text: buildDocPrompt(service.store.promptInfo(id), s.threads, true, s.comments),
      itemCount: s.threads.length + s.comments.length,
      attachments: commentAttachments(s.threads, true),
    });
  });
  get("/api/docs/:id/comments/history", (c) => {
    const id = param(c, "id"),
      threads = service.conversations.list(id),
      comments = service.conversations.docComments(id);
    return json({
      threads,
      comments,
      text: buildDocPrompt(service.store.promptInfo(id), threads, false, comments),
      itemCount: threads.length + comments.length,
      attachments: commentAttachments(threads),
    });
  });
  api.post("/api/docs/:id/lifecycle", async (c) => {
    const b = await body(c);
    if (!["trashed", "restored"].includes(String(b.event)))
      throw new DocError("Invalid lifecycle event");
    const result = (await write(
      c,
      b.event === "trashed" ? "docs_trash" : "docs_restore",
      { doc_id: param(c, "id"), comment: (b.comment as Input | undefined)?.body },
      b,
    )) as Input;
    return json(result);
  });
  api.post("/api/docs/trash", async (c) => {
    const b = await body(c);
    if (!Array.isArray(b.items) || b.items.length > 100)
      throw new DocError("Supply up to 100 trash items");
    const results = [];
    for (const item of b.items as Input[]) {
      try {
        const result = (await write(
          c,
          "docs_trash",
          { doc_id: item.id, comment: (b.comment as Input | undefined)?.body },
          { ...b, operationKey: item.operationKey },
        )) as { event: { id: string }; replayed: boolean; notification: { state: string } };
        results.push({
          id: item.id,
          state: "trashed",
          eventId: result.event.id,
          replayed: result.replayed,
          notification: result.notification ?? { state: "none" },
        });
      } catch (e) {
        if (
          e instanceof AppError &&
          e.code === "doc_conflict" &&
          w.access.doc(String(item.id)) &&
          w.one<{ state: string }>("SELECT state FROM docs WHERE id=?", String(item.id))?.state ===
            "trashed"
        )
          results.push({ id: item.id, state: "skipped", reason: "already_trashed" });
        else
          results.push({
            id: item.id,
            state: "failed",
            status: e instanceof AppError ? e.status : 500,
            error: e instanceof Error ? e.message : "Trash failed",
          });
      }
    }
    return json({ results });
  });
  get("/api/docs/:id/watchers", (c) => json(service.notifications.watchers(param(c, "id"))));
  api.post("/api/docs/:id/submit", async (c) => {
    const b = await body(c);
    return json(
      await write(c, "docs_submit", { doc_id: param(c, "id"), recipients: b.recipients }, b),
    );
  });
  get("/api/docs/:id/viewed", (c) => json(service.store.viewed(param(c, "id"))));
  api.put("/api/docs/:id/viewed", async (c) => {
    const b = await body(c);
    return json(await write(c, "docs_mark_viewed", { doc_id: param(c, "id"), input: b }, b));
  });
  return api;
}
