import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validatePublication } from "../server/publication.ts";
import { AppError, type Operation, operations } from "../shared/contracts.ts";
import { buildDocPrompt, docThreadTargetLabel } from "../shared/doc-prompt.ts";
import type {
  Doc,
  DocClaim,
  DocComment,
  DocCommentRead,
  DocCommentResult,
  DocDetail,
  DocFile,
  DocLifecycleResponse,
  DocReanchorResult,
  DocThread,
  DocVersion,
} from "../shared/docs.ts";
import { captureFiles } from "./capture.ts";
import { captureGitCommit, captureGitDiff, captureGitFiles } from "./capture-git.ts";
import type { Client } from "./client.ts";
import { downloadDoc } from "./doc-download.ts";
import { reviewReplyGuide } from "./doc-guide.ts";
import { downloadCommentImages, readAttachmentFiles } from "./doc-images.ts";
import { docTarget, type DocFlags as Flags, metadata, validateDocOptions } from "./doc-options.ts";
import { stageLargeFiles } from "./doc-upload.ts";
import { watchDoc, watcherIdentity } from "./doc-watch.ts";
import { detectPublisherRemote } from "./publisher-remote.ts";

const readText = (path: string) =>
  new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path === "-" ? 0 : path));
const writeOutput = (bytes: string | Uint8Array) =>
  new Promise<void>((resolve, reject) =>
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve())),
  );
const warnListen = (result: unknown) => {
  const warning = (result as { listen_warning?: unknown } | null)?.listen_warning;
  if (typeof warning === "string") console.error(`Warning: ${warning}`);
};
export async function docCommand(client: Client, p: string[], f: Flags) {
  const verb = p[1],
    id = p[2],
    text = (key: string) => (typeof f[key] === "string" ? (f[key] as string) : undefined);
  validateDocOptions(verb, p, f);
  const stdinText = ["title", "summary", "body", "label", "version-label", "remote"];
  const stdinInputs = [...stdinText, "input", "patch", "body-file"].filter(
    (name) => f[name] === "-",
  );
  if (stdinInputs.length > 1) throw new Error("Only one input can read stdin");
  if (stdinInputs.length && stdinText.includes(stdinInputs[0]))
    f = { ...f, [stdinInputs[0]]: readText("-") };
  const print = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v));
  const report = <T>(value: T, line: (value: T) => string) => {
    print(f.json ? value : line(value));
    return value;
  };
  const key = text("key") ?? randomUUID(),
    phaseKey = (phase: string) =>
      createHash("sha256")
        .update(JSON.stringify([key, phase]))
        .digest("hex"),
    call = (op: Operation, input: Record<string, unknown> = {}) =>
      client.call(
        op,
        Object.fromEntries(
          Object.entries({ operation_key: key, ...input }).filter(
            ([k]) => k in operations[op].schema.shape,
          ),
        ),
      );
  const get = async (path: string) => (await client.request(path)).json();
  const requireId = () => {
    if (!id) throw new Error("Supply a doc or thread ID");
    return encodeURIComponent(id);
  };
  const base = () => `/api/docs/${requireId()}`;
  const inputFile = () => (f.input ? JSON.parse(readText(String(f.input))) : {});
  const body = () => (f["body-file"] ? readText(String(f["body-file"])) : text("body"));
  const detail = () => client.call<DocDetail>("docs_get", { doc_id: id });
  const version = async () =>
    f.version ? Number(f.version) : ((await detail()).versions.at(-1)?.seq ?? 0);
  const capture = async (kind: string) => {
    const root = resolve(text("root") ?? ".");
    if (f.input) {
      if (
        ["root", "path", "ref", "patch", "commit", "base", "head"].some((k) => f[k] !== undefined)
      )
        throw new Error("Use --input or capture flags, not both");
      const content = inputFile();
      if (content.kind !== kind) throw new Error("Input kind must match doc kind");
      return content;
    }
    const selectors = ["patch", "commit", "base"].filter((k) => f[k] !== undefined);
    if (selectors.length > 1) throw new Error("Choose one diff capture mode");
    if (f.head && !f.base) throw new Error("--head requires --base");
    if (kind === "diff") {
      if (f.ref || f.path) throw new Error("Diff captures do not accept --ref or --path");
      const patch = f.patch
        ? readText(String(f.patch))
        : f.commit
          ? await captureGitCommit(root, String(f.commit))
          : f.base
            ? await captureGitDiff(root, String(f.base), text("head") ?? "WORKING")
            : null;
      if (patch === null)
        throw new Error("Diff publication needs --patch FILE, --commit SHA, or --base REF");
      return { kind, patch };
    }
    if (selectors.length || f.head) throw new Error("Diff capture flags require kind diff");
    const paths = (f.path as string[] | undefined) ?? ["."];
    return {
      kind,
      files: f.ref
        ? await captureGitFiles(root, String(f.ref), paths)
        : await captureFiles(root, paths),
    };
  };
  const requestReview = async (
    docId: string,
    title: string | null | undefined,
    expected?: number,
  ) => {
    if (!f["request-review"]) return {};
    try {
      const review = await call("tasks_create", {
        operation_key: phaseKey("review"),
        review_doc_id: docId,
        reuse_open_review: true,
        title: `Review ${title ?? "Untitled document"}`,
        body: text("summary"),
        assignee: { kind: "owner", id: "owner" },
      });
      return { review };
    } catch (error) {
      const seq = verb === "publish" ? ` --expected-seq ${expected}` : "";
      console.error(
        `Review request not confirmed for ${docId}. Retry unchanged ${verb} with --key ${JSON.stringify(key)}${seq}.`,
      );
      throw error;
    }
  };
  const publish = async (
    docId: string,
    content: unknown,
    expected: number,
    publicationKey: string,
    title: string | null | undefined,
  ) => {
    let result: Record<string, unknown>;
    try {
      const staged = await stageLargeFiles(content, async (data) => {
        const uploaded = (await call("docs_upload", { doc_id: docId, data })) as {
          hash: string;
        };
        return uploaded.hash;
      });
      result = (await call("docs_publish", {
        operation_key: publicationKey,
        doc_id: docId,
        expected_seq: expected,
        content: staged,
        label: text("version-label") ?? text("label"),
        summary: text("summary"),
        task_id: text("task"),
        listen: !f["no-listen"],
      })) as Record<string, unknown>;
    } catch (error) {
      console.error(
        `Publication not confirmed: ${JSON.stringify({ doc_id: docId, key: publicationKey, expected_seq: expected })}. Retry publish with unchanged capture and metadata, --key and --expected-seq shown above.`,
      );
      throw error;
    }
    warnListen(result);
    return {
      ...result,
      ...(await requestReview(docId, title, expected)),
      url: `${client.url}/?view=library&doc=${encodeURIComponent(docId)}`,
    };
  };
  if (verb === "create") {
    const kind = text("kind") ?? "files";
    const hasCapture = ["root", "path", "ref", "patch", "commit", "base", "input"].some(
      (k) => f[k] !== undefined,
    );
    if (
      !hasCapture &&
      ((!f["request-review"] && f.summary !== undefined) ||
        ["label", "version-label", "head", "expected-seq", "no-listen"].some(
          (k) => f[k] !== undefined,
        ))
    )
      throw new Error("Publication flags require capture flags");
    if (f["expected-seq"] !== undefined && Number(f["expected-seq"]) !== 0)
      throw new Error("Initial publication requires --expected-seq 0");
    const content = hasCapture ? await capture(kind) : undefined;
    if (hasCapture)
      await validatePublication({
        content,
        expectedSeq: 0,
        publicationKey: phaseKey("publish"),
        actor: { role: "human", sessionId: null },
        label: text("version-label") ?? text("label"),
        summary: text("summary"),
      });
    const remote = f.remote
      ? text("remote")
      : (await detectPublisherRemote(process.cwd())).remote?.url;
    let doc: { id: string };
    try {
      doc = (await call("docs_create", {
        kind,
        title: text("title"),
        tags: text("tag") ? [text("tag")] : undefined,
        project_id: text("project"),
        task_id: text("task"),
        remote_url: remote,
        meta: {
          ...(client.operator.operator_kind === "agent" && client.operator.session_id
            ? { session: client.operator.session_id }
            : {}),
          ...metadata(f),
        },
      })) as { id: string };
    } catch (error) {
      if (error instanceof AppError && error.status >= 400 && error.status < 500) throw error;
      console.error(
        `Creation not confirmed. Retry unchanged create with --key ${JSON.stringify(key)}.`,
      );
      throw error;
    }
    if (!hasCapture) print({ ...doc, ...(await requestReview(doc.id, text("title"))) });
    else
      print({
        ...doc,
        publication: await publish(doc.id, content, 0, phaseKey("publish"), text("title")),
        url: `${client.url}/?view=library&doc=${encodeURIComponent(doc.id)}`,
      });
    return;
  }
  if (verb === "page") {
    print(
      await call("docs_page_get", {
        doc_id: id,
        version_seq: f.version ? Number(f.version) : undefined,
      }),
    );
    return;
  }
  if (["page-edit", "snapshot", "restore-snapshot"].includes(verb)) {
    const revision = Number(f.revision);
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new Error("Supply --revision from doc page");
    const operation =
      verb === "snapshot"
        ? "docs_snapshot"
        : verb === "page-edit"
          ? "docs_page_edit"
          : "docs_restore_snapshot";
    print(
      await call(operation, {
        doc_id: id,
        expected_revision: revision,
        label: text("label"),
        edits: verb === "page-edit" ? inputFile() : undefined,
        version_seq: f.version ? Number(f.version) : undefined,
      }),
    );
    return;
  }
  if (verb === "publish") {
    const d = await detail();
    print(
      await publish(
        id,
        await capture(d.kind),
        f["expected-seq"] === undefined ? (d.versions.at(-1)?.seq ?? 0) : Number(f["expected-seq"]),
        key,
        d.title,
      ),
    );
    return;
  }
  if (verb === "tags") {
    print(await call("docs_tags", { branch: text("prefix"), project_id: text("project") }));
    return;
  }
  if (verb === "tag") {
    print(await call("docs_tag", { doc_id: id, tag: text("tag"), assigned: !f.remove }));
    return;
  }
  if (verb === "list" || verb === "search") {
    const meta = metadata(f);
    if (f.mine) {
      if (!client.operator.session_id) throw new Error("--mine requires an agent session");
      meta.session = client.operator.session_id;
    }
    print(
      await client.call(verb === "list" ? "docs_list" : "docs_search", {
        project_id: text("project"),
        tag: text("tag"),
        tag_prefix: text("tag-prefix"),
        untagged: !!f.untagged,
        state: text("state"),
        kind: text("kind"),
        cursor: f.cursor ? Number(f.cursor) : 0,
        limit: f.limit ? Number(f.limit) : 50,
        ...(verb === "list"
          ? { meta }
          : {
              query: id,
              history: text("history") ?? (f.all ? "all" : "latest"),
              attention: !!f.attention,
              type: text("type") ?? "all",
            }),
      }),
    );
    return;
  }
  if (verb === "versions") {
    report((await detail()).versions as DocVersion[], (versions) =>
      versions
        .map(
          (version) =>
            `v${version.seq}${version.label ? ` · ${version.label}` : ""} · ${version.publishedAt}${version.summary ? `\n  ${version.summary}` : ""}`,
        )
        .join("\n"),
    );
    return;
  }
  if (verb === "thread-delete") {
    report(await call("doc_threads_delete", { thread_id: id }), () => `Deleted ${id}`);
    return;
  }
  if (verb === "show") {
    print(await detail());
    return;
  }
  if (verb === "files") {
    report(
      await client.call<DocFile[]>("docs_files", {
        doc_id: id,
        version_seq: await version(),
      }),
      (files) =>
        files.map((file) => `${file.path}\t${file.mediaType}\t${file.byteLength}`).join("\n"),
    );
    return;
  }
  if (verb === "source") {
    if (f.start === undefined && f.limit === undefined) {
      print(
        await get(
          `${base()}/versions/${await version()}/source?path=${encodeURIComponent((f.path as string[])[0])}`,
        ),
      );
      return;
    }
    print(
      await client.call("docs_read_file", {
        doc_id: id,
        version_seq: await version(),
        path: (f.path as string[])?.[0],
        start_line: f.start ? Number(f.start) : 1,
        limit: f.limit ? Number(f.limit) : 200,
      }),
    );
    return;
  }
  if (["download", "patch", "image"].includes(verb)) {
    const path =
      verb === "image"
        ? `${base()}/attachments/${encodeURIComponent(String(f.image))}`
        : `${base()}/versions/${await version()}/${verb === "patch" ? "patch" : `resource?path=${encodeURIComponent((f.path as string[])?.[0] ?? "")}`}`;
    const bytes = await downloadDoc(await client.request(path), text("output"));
    if (f.output) print({ saved: true, bytes });
    return;
  }
  type Discussion = Required<DocCommentRead>;
  const deliverComments = async (result: Discussion) => {
    const files: Record<string, string> = {};
    if (f["attachments-dir"]) {
      const saved = await downloadCommentImages(
        client,
        result.attachments,
        resolve(String(f["attachments-dir"])),
      );
      result.attachments.forEach((attachment, index) => {
        files[attachment.id] = saved[index];
      });
    }
    const output = f.json
      ? JSON.stringify({ ...result, files })
      : result.text +
        (Object.keys(files).length ? `\nSaved attachments: ${JSON.stringify(files)}\n` : "") +
        (result.itemCount && client.operator.operator_kind === "agent" && !f.all
          ? `\n---\n${reviewReplyGuide}\n`
          : "");
    await writeOutput(`${output}\n`);
  };
  async function receiveBatch(batch?: string, watcher: Record<string, unknown> = {}) {
    const result = await client.call<Discussion & { batch_id: string }>("docs_batch_fetch", {
      doc_id: id,
      batch_id: batch,
      ...watcher,
    });
    await deliverComments(result);
    if (!f["no-ack"])
      await call("docs_batch_ack", { doc_id: id, batch_id: result.batch_id, ...watcher });
  }
  if (
    verb === "comments" &&
    (f.batch || (client.operator.operator_kind === "agent" && !f.all && !f.threads))
  ) {
    await receiveBatch(text("batch"));
    return;
  }
  if (verb === "comments") {
    const result = await client.call<Discussion>("doc_comments_fetch", {
      doc_id: id,
      view: f.all ? "history" : "pending",
      threads: text("threads")?.split(","),
    });
    await deliverComments(result);
    return;
  }
  if (verb === "watch") {
    const watcher = watcherIdentity(client, text("name"));
    const result = await watchDoc(
      client,
      id,
      f.timeout === undefined ? 0 : Number(f.timeout),
      watcher,
    );
    if (result.result === "comments") {
      if (!result.batchId) throw new Error("Watch returned comments without a discussion batch");
      await receiveBatch(result.batchId, watcher);
      process.exitCode = 10;
      return;
    }
    if (result.result === "trashed") {
      if ("versionSeq" in result)
        await writeOutput(
          `In Trash · ${result.versionSeq ? `v${result.versionSeq}` : "no snapshot yet"}\n`,
        );
      if (result.event?.comment?.body) await writeOutput(`${result.event.comment.body}\n`);
      process.exitCode = 0;
    } else if (result.result === "timeout") process.exitCode = 2;
    else if (result.result === "superseded" || result.result === "cancelled") process.exitCode = 4;
    else if (result.result === "deleted") throw new Error("Doc was deleted while watching");
    return;
  }
  if (verb === "prompt") {
    const d = await detail();
    console.log(
      buildDocPrompt(
        d,
        d.threads,
        false,
        d.events.flatMap((e) => (e.comment ? [e.comment] : [])),
      ),
    );
    return;
  }
  if (verb === "thread-source") {
    print(await get(`/api/threads/${requireId()}/source`));
    return;
  }
  if (verb === "comment-show") {
    print(await client.call("doc_comments_get", { comment_id: id }));
    return;
  }
  if (
    verb === "thread-add" ||
    verb === "comment" ||
    verb === "thread-edit" ||
    verb === "comment-edit"
  ) {
    const target = docTarget(f);
    const message = body();
    const input: Record<string, unknown> = {
      ...inputFile(),
      ...(message === undefined ? {} : { body: message }),
      ...(target ? { target } : {}),
      ...(f.attach
        ? { attachments: await readAttachmentFiles(f.attach as string[], process.cwd()) }
        : f["clear-attachments"]
          ? { attachments: [] }
          : {}),
      ...(f.frame
        ? { mediaSnapshot: (await readAttachmentFiles([String(f.frame)], process.cwd()))[0] }
        : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.resolve !== undefined ? { resolve: f.resolve } : {}),
    };
    if (verb === "thread-add" && !("target" in input))
      Object.assign(input, { target: { kind: "doc" } });
    if (verb === "comment") {
      if (input.resolve === true && (typeof input.body !== "string" || !input.body.trim()))
        throw new Error(
          "Supply a one-sentence change summary with --body or --body-file to resolve",
        );
      const target = input.target as Record<string, unknown> | undefined;
      if (target && "path" in target && !input.reanchor) {
        const thread = (await get(`/api/threads/${requireId()}`)) as DocThread;
        const latest =
          f["expected-seq"] === undefined
            ? (
                await client.call<DocDetail>("docs_get", {
                  doc_id: thread.docId,
                })
              ).versions.at(-1)?.seq
            : Number(f["expected-seq"]);
        if (f["expected-seq"] !== undefined || target.versionSeq === latest) {
          if (!("anchor" in thread))
            throw new Error("Backend does not support guarded reanchoring");
          input.reanchor = {
            expectedSeq: latest,
            expectedAnchorRevision:
              f["expected-anchor"] === undefined
                ? (thread.anchor?.revision ?? 0)
                : Number(f["expected-anchor"]),
          };
        } else if (f["expected-anchor"] !== undefined)
          throw new Error("Historical targets do not reanchor");
      } else if (
        (!target || !("path" in target)) &&
        (f["expected-seq"] !== undefined || f["expected-anchor"] !== undefined)
      )
        throw new Error("Revision guards require a document target");
    }
    try {
      const result = await call(
        verb === "thread-add"
          ? "doc_threads_add"
          : verb === "comment"
            ? "doc_comments_add"
            : verb === "thread-edit"
              ? "doc_threads_edit"
              : "doc_comments_edit",
        { doc_id: id, thread_id: id, comment_id: id, input },
      );
      if (verb === "thread-add")
        report(result as DocThread, (thread) => `${thread.id} · ${docThreadTargetLabel(thread)}`);
      else if (verb === "thread-edit")
        report(result as DocThread, (thread) => `Updated ${thread.id} [${thread.status}]`);
      else if (verb === "comment") {
        const comment = result as DocCommentResult;
        report(
          comment,
          (reply) =>
            `${reply.id} on ${reply.threadId}${input.reanchor ? " · thread re-anchored" : ""}${reply.threadResolved ? " · thread resolved" : ""}`,
        );
        if (input.resolve && !comment.threadResolved) {
          console.error(
            "Reply posted. The server did not confirm resolution. Check the thread before retrying.",
          );
          process.exitCode = 1;
        }
      } else report(result as DocComment, (comment) => `Updated ${comment.id}`);
    } catch (error) {
      if (input.resolve && error instanceof AppError && error.status >= 400 && error.status < 500)
        throw error;
      console.error(
        `Message not confirmed. Retry unchanged input: ${JSON.stringify({ key, ...((input.reanchor as object) ?? {}) })}. Preserve --expected-seq and --expected-anchor when present.`,
      );
      throw error;
    }
    return;
  }
  if (verb === "claim" || verb === "release") {
    report(
      (await call(verb === "claim" ? "doc_threads_claim" : "doc_threads_release", {
        thread_ids: p.slice(2),
      })) as DocClaim[] | { released: string[] },
      (result) =>
        Array.isArray(result)
          ? `Claimed ${result.map((claim) => claim.threadId).join(", ")} until ${result[0]?.expiresAt}`
          : `Released ${result.released.join(", ")}`,
    );
    return;
  }
  if (verb === "reanchor") {
    let docId: string;
    let input: Record<string, unknown>;
    if (f.input) {
      if (
        [
          "target",
          "file",
          "view",
          "line",
          "quote",
          "selector",
          "route",
          "side",
          "frame",
          "expected-anchor",
        ].some((k) => f[k] !== undefined)
      )
        throw new Error("Bulk targets and revisions belong in --input");
      docId = text("doc") ?? id;
      const raw = inputFile();
      if (Array.isArray(raw)) {
        if (!f.version) throw new Error("Bulk arrays require --version");
        input = { expectedSeq: Number(f.version), items: raw };
      } else {
        if (f.version) throw new Error("Object input already contains expectedSeq; omit --version");
        input = raw;
      }
    } else {
      if (f.doc) throw new Error("--doc requires bulk --input");
      const target = docTarget(f, true);
      if (!target || !("versionSeq" in target)) throw new Error("Supply a reanchor destination");
      const thread = (await get(`/api/threads/${requireId()}`)) as DocThread;
      if (!("anchor" in thread)) throw new Error("Backend does not support guarded reanchoring");
      docId = thread.docId;
      input = {
        expectedSeq: target.versionSeq,
        items: [
          {
            threadId: id,
            target,
            expectedAnchorRevision:
              f["expected-anchor"] === undefined
                ? (thread.anchor?.revision ?? 0)
                : Number(f["expected-anchor"]),
            ...(f.frame
              ? { mediaSnapshot: (await readAttachmentFiles([String(f.frame)], process.cwd()))[0] }
              : {}),
          },
        ],
      };
    }
    if (!docId) throw new Error("Supply a doc ID for bulk reanchoring");
    try {
      report(
        (await call("doc_threads_reanchor", {
          doc_id: docId,
          input,
        })) as DocReanchorResult,
        (result) =>
          result.results
            .map(
              (item) =>
                `${item.threadId} anchor revision ${item.revision}${item.changed ? "" : " (unchanged)"}`,
            )
            .join("\n"),
      );
    } catch (error) {
      console.error(
        `Reanchor not confirmed. Retry unchanged input: ${JSON.stringify({ key, expectedSeq: input.expectedSeq, revisions: (input.items as { threadId: string; expectedAnchorRevision: number }[])?.map(({ threadId, expectedAnchorRevision }) => ({ threadId, expectedAnchorRevision })) })}`,
      );
      throw error;
    }
    return;
  }
  if (verb === "edit") {
    report(
      (await call("docs_edit", {
        doc_id: id,
        input: {
          ...inputFile(),
          ...(f.title ? { title: f.title } : {}),
          ...(f.meta ? { meta: metadata(f) } : {}),
        },
      })) as Doc,
      (doc) => `Updated ${doc.id} · ${doc.title ?? "Untitled"}`,
    );
    return;
  }
  if (verb === "keep-latest") {
    const source = await detail();
    const expected =
      f["expected-seq"] === undefined
        ? (source.latestVersion?.seq ?? 0)
        : Number(f["expected-seq"]);
    if (!expected && !f["snapshot-current"])
      throw new Error("No saved version. For a Page, use --snapshot-current.");
    const result = (await call("docs_keep_latest", {
      doc_id: id,
      expected_seq: expected,
      expected_revision:
        f.revision !== undefined ? Number(f.revision) : source.pageRevisions?.current,
      snapshot_current: f["snapshot-current"] === true,
    })) as { replacementId: string };
    report(result, () => `Created ${result.replacementId} and moved ${id} to Trash`);
    return;
  }
  if (verb === "recipients" || verb === "deliveries") {
    print(
      await call(verb === "recipients" ? "docs_recipients" : "docs_deliveries", {
        doc_id: id,
        version_seq: f.version ? Number(f.version) : undefined,
      }),
    );
    return;
  }
  if (verb === "retry") {
    print(
      await call("docs_retry_delivery", {
        doc_id: id,
        batch_id: text("batch"),
        recipient: (f.recipient as string[] | undefined)?.[0],
      }),
    );
    return;
  }
  if (["trash", "restore", "delete", "listen", "unlisten", "submit", "watchers"].includes(verb)) {
    const result = await call(`docs_${verb}` as Operation, {
      doc_id: id,
      comment: body(),
      recipients: f.recipient,
      mode: text("mode") ?? "explicit",
    });
    if (verb === "trash" || verb === "restore")
      report(
        result as DocLifecycleResponse,
        ({ event, replayed, notification }) =>
          `${event.event === "trashed" ? "Trashed" : "Restored"} ${event.docId}${replayed ? " (already committed)" : ""} · notification ${notification.state}${event.comment ? ` · comment ${event.comment.id}` : ""}`,
      );
    else if (verb === "delete") report(result, () => `Deleted ${id}`);
    else if (verb === "unlisten") report(result, () => `Stopped listening to ${id}`);
    else {
      if (verb === "listen") warnListen(result);
      print(result);
    }
    return;
  }
  if (verb === "stat") {
    print(await client.call("docs_usage", { window: text("window") ?? "daily" }));
    return;
  }
  if (verb === "gc") {
    const input = inputFile();
    if (f.ttl !== undefined) {
      if (input.ttlDays !== undefined) throw new Error("Use --ttl or input.ttlDays, not both");
      if (!/^[1-9]\d*d$/.test(String(f.ttl)))
        throw new Error("--ttl requires whole days, such as 30d");
      input.ttlDays = Number(String(f.ttl).slice(0, -1));
      if (input.ttlDays > 36500) throw new Error("--ttl must be between 1d and 36500d");
    }
    const result = (await call("docs_gc", { input: { ...input, dryRun: !f.apply } })) as {
      failures: unknown[];
      cleanupError?: string;
    };
    print(result);
    if (result.failures.length || result.cleanupError) process.exitCode = 1;
    return;
  }
  throw new Error("Unknown doc command. Run allgather help.");
}
