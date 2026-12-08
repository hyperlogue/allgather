import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validatePublication } from "../server/publication.ts";
import { artifactThreadTargetLabel, buildArtifactPrompt } from "../shared/artifact-prompt.ts";
import type {
  Artifact,
  ArtifactClaim,
  ArtifactComment,
  ArtifactCommentAcknowledgment,
  ArtifactDetail,
  ArtifactFile,
  ArtifactLifecycleResponse,
  ArtifactReanchorResult,
  ArtifactThread,
  ArtifactVersion,
} from "../shared/artifacts.ts";
import type { ArtifactAttachment } from "../shared/attachments.ts";
import { type Operation, operations } from "../shared/contracts.ts";
import { downloadArtifact } from "./artifact-download.ts";
import { artifactGuide } from "./artifact-guide.ts";
import { downloadCommentImages, readAttachmentFiles } from "./artifact-images.ts";
import {
  artifactTarget,
  type ArtifactFlags as Flags,
  metadata,
  validateArtifactOptions,
} from "./artifact-options.ts";
import { stageLargeFiles } from "./artifact-upload.ts";
import { watchArtifact, watchOperator } from "./artifact-watch.ts";
import { captureFiles } from "./capture.ts";
import { captureGitCommit, captureGitDiff, captureGitFiles } from "./capture-git.ts";
import type { Client } from "./client.ts";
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
export async function artifactCommand(client: Client, p: string[], f: Flags) {
  const verb = p[1],
    id = p[2],
    text = (key: string) => (typeof f[key] === "string" ? (f[key] as string) : undefined);
  validateArtifactOptions(verb, p, f);
  const stdinText = ["title", "summary", "body", "label", "version-label", "remote"];
  const stdinInputs = [...stdinText, "input", "patch", "body-file"].filter(
    (name) => f[name] === "-",
  );
  if (stdinInputs.length > 1) throw new Error("Only one input can read stdin");
  if (stdinInputs.length && stdinText.includes(stdinInputs[0]))
    f = { ...f, [stdinInputs[0]]: readText("-") };
  if (verb === "guide") {
    console.log(f.json ? JSON.stringify({ guide: artifactGuide(id) }) : artifactGuide(id));
    return;
  }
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
    if (!id) throw new Error("Supply an artifact or thread ID");
    return encodeURIComponent(id);
  };
  const base = () => `/api/docs/${requireId()}`;
  const inputFile = () => (f.input ? JSON.parse(readText(String(f.input))) : {});
  const body = () => (f["body-file"] ? readText(String(f["body-file"])) : text("body"));
  const detail = () => client.call<ArtifactDetail>("docs_get", { artifact_id: id });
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
      if (content.kind !== kind) throw new Error("Input kind must match artifact kind");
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
  const publish = async (
    artifactId: string,
    content: unknown,
    expected: number,
    publicationKey: string,
  ) => {
    try {
      const staged = await stageLargeFiles(content, async (data) => {
        const uploaded = (await call("docs_upload", { artifact_id: artifactId, data })) as {
          hash: string;
        };
        return uploaded.hash;
      });
      const result = await call("docs_publish", {
        operation_key: publicationKey,
        artifact_id: artifactId,
        expected_seq: expected,
        content: staged,
        label: text("version-label") ?? text("label"),
        summary: text("summary"),
        task_id: text("task"),
        listen: !f["no-listen"],
      });
      warnListen(result);
      return {
        ...(result as Record<string, unknown>),
        url: `${client.url}/?view=library&doc=${encodeURIComponent(artifactId)}`,
      };
    } catch (error) {
      console.error(
        `Publication not confirmed: ${JSON.stringify({ artifact_id: artifactId, key: publicationKey, expected_seq: expected })}. Retry publish with unchanged capture and metadata, --key and --expected-seq shown above.`,
      );
      throw error;
    }
  };
  if (verb === "create") {
    const kind = text("kind") ?? "files";
    const hasCapture = ["root", "path", "ref", "patch", "commit", "base", "input"].some(
      (k) => f[k] !== undefined,
    );
    if (
      !hasCapture &&
      ["summary", "label", "version-label", "head", "expected-seq", "no-listen"].some(
        (k) => f[k] !== undefined,
      )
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
    let artifact: { id: string };
    try {
      artifact = (await call("docs_create", {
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
      console.error(
        `Creation not confirmed. Retry unchanged create with --key ${JSON.stringify(key)}.`,
      );
      throw error;
    }
    if (!hasCapture) print(artifact);
    else
      print({
        ...artifact,
        publication: await publish(artifact.id, content, 0, phaseKey("publish")),
        url: `${client.url}/?view=library&doc=${encodeURIComponent(artifact.id)}`,
      });
    return;
  }
  if (verb === "page") {
    print(
      await call("docs_page_get", {
        artifact_id: id,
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
        artifact_id: id,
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
      ),
    );
    return;
  }
  if (verb === "tags") {
    print(await call("docs_tags", { branch: text("prefix"), project_id: text("project") }));
    return;
  }
  if (verb === "tag") {
    print(await call("docs_tag", { artifact_id: id, tag: text("tag"), assigned: !f.remove }));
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
    report((await detail()).versions as ArtifactVersion[], (versions) =>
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
      await client.call<ArtifactFile[]>("docs_files", {
        artifact_id: id,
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
        artifact_id: id,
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
    const bytes = await downloadArtifact(await client.request(path), text("output"));
    if (f.output) print({ saved: true, bytes });
    return;
  }
  const fetchComments = async () =>
    (await get(
      `${base()}/comments/${f.all ? "history" : "pending"}${f.threads ? `?threads=${encodeURIComponent(String(f.threads))}` : ""}`,
    )) as {
      text: string;
      acknowledgment?: ArtifactCommentAcknowledgment;
      attachments: ArtifactAttachment[];
      itemCount: number;
    };
  const deliverComments = async (
    result: Awaited<ReturnType<typeof fetchComments>>,
    subscribe: boolean,
  ) => {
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
        (Object.keys(files).length ? `\nSaved attachments: ${JSON.stringify(files)}\n` : "");
    await writeOutput(`${output}\n`);
    if (verb === "watch" && (await detail()).state === "trashed") return false;
    if (result.acknowledgment && !f.all && !f["no-ack"]) {
      await call("doc_comments_ack", {
        artifact_id: id,
        receipt: result.acknowledgment,
        ...(verb === "watch" ? watchOperator(client) : {}),
      });
      if (subscribe && client.operator.operator_kind === "agent") {
        try {
          await call("docs_listen", {
            artifact_id: id,
            mode: "explicit",
            operation_key: phaseKey("listen"),
          });
        } catch (error) {
          console.error(
            `Comments delivered, but subscription failed: ${(error as Error).message}. Use artifact listen or watch.`,
          );
        }
      }
    }
    return true;
  };
  async function receiveBatch(batch?: string) {
    const result = await client.call<
      Awaited<ReturnType<typeof fetchComments>> & { batch_id: string }
    >("docs_batch_fetch", { artifact_id: id, batch_id: batch });
    await deliverComments(result, false);
    if (!f["no-ack"]) await call("docs_batch_ack", { artifact_id: id, batch_id: result.batch_id });
  }
  if (
    verb === "comments" &&
    (f.batch || (client.operator.operator_kind === "agent" && !f.all && !f.threads))
  ) {
    await receiveBatch(text("batch"));
    return;
  }
  if (verb === "comments") {
    await deliverComments(await fetchComments(), true);
    return;
  }
  if (verb === "watch") {
    const result = await watchArtifact(client, id, f.timeout === undefined ? 0 : Number(f.timeout));
    if (result.result === "comments" && result.batchId) {
      await receiveBatch(result.batchId);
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
    else if (result.result === "deleted") throw new Error("Artifact was deleted while watching");
    else {
      try {
        process.exitCode = (await deliverComments(await fetchComments(), false)) ? 10 : 0;
      } catch (error) {
        if ((error as { status?: number }).status !== 409) throw error;
        process.exitCode = (await detail()).state === "trashed" ? 0 : 4;
      }
    }
    return;
  }
  if (verb === "prompt") {
    const d = await detail();
    console.log(
      buildArtifactPrompt(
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
    const target = artifactTarget(f);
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
    };
    if (verb === "thread-add" && !("target" in input))
      Object.assign(input, { target: { kind: "artifact" } });
    if (verb === "comment") {
      const target = input.target as Record<string, unknown> | undefined;
      if (target && "path" in target && !input.reanchor) {
        const thread = (await get(`/api/threads/${requireId()}`)) as ArtifactThread;
        const latest =
          f["expected-seq"] === undefined
            ? (
                await client.call<ArtifactDetail>("docs_get", {
                  artifact_id: thread.artifactId,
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
        { artifact_id: id, thread_id: id, comment_id: id, input },
      );
      if (verb === "thread-add")
        report(
          result as ArtifactThread,
          (thread) => `${thread.id} · ${artifactThreadTargetLabel(thread)}`,
        );
      else if (verb === "thread-edit")
        report(result as ArtifactThread, (thread) => `Updated ${thread.id} [${thread.status}]`);
      else if (verb === "comment")
        report(
          result as ArtifactComment,
          (comment) =>
            `${comment.id} on ${comment.threadId}${input.reanchor ? " · thread re-anchored" : ""}`,
        );
      else report(result as ArtifactComment, (comment) => `Updated ${comment.id}`);
    } catch (error) {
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
      })) as ArtifactClaim[] | { released: string[] },
      (result) =>
        Array.isArray(result)
          ? `Claimed ${result.map((claim) => claim.threadId).join(", ")} until ${result[0]?.expiresAt}`
          : `Released ${result.released.join(", ")}`,
    );
    return;
  }
  if (verb === "reanchor") {
    let artifactId: string;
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
      artifactId = text("artifact") ?? id;
      const raw = inputFile();
      if (Array.isArray(raw)) {
        if (!f.version) throw new Error("Bulk arrays require --version");
        input = { expectedSeq: Number(f.version), items: raw };
      } else {
        if (f.version) throw new Error("Object input already contains expectedSeq; omit --version");
        input = raw;
      }
    } else {
      if (f.artifact) throw new Error("--artifact requires bulk --input");
      const target = artifactTarget(f, true);
      if (!target || !("versionSeq" in target)) throw new Error("Supply a reanchor destination");
      const thread = (await get(`/api/threads/${requireId()}`)) as ArtifactThread;
      if (!("anchor" in thread)) throw new Error("Backend does not support guarded reanchoring");
      artifactId = thread.artifactId;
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
    if (!artifactId) throw new Error("Supply an artifact ID for bulk reanchoring");
    try {
      report(
        (await call("doc_threads_reanchor", {
          artifact_id: artifactId,
          input,
        })) as ArtifactReanchorResult,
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
        artifact_id: id,
        input: {
          ...inputFile(),
          ...(f.title ? { title: f.title } : {}),
          ...(f.meta ? { meta: metadata(f) } : {}),
        },
      })) as Artifact,
      (artifact) => `Updated ${artifact.id} · ${artifact.title ?? "Untitled"}`,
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
      artifact_id: id,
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
        artifact_id: id,
        version_seq: f.version ? Number(f.version) : undefined,
      }),
    );
    return;
  }
  if (verb === "retry") {
    print(
      await call("docs_retry_delivery", {
        artifact_id: id,
        batch_id: text("batch"),
        recipient: (f.recipient as string[] | undefined)?.[0],
      }),
    );
    return;
  }
  if (["trash", "restore", "delete", "listen", "unlisten", "submit", "watchers"].includes(verb)) {
    const result = await call(`docs_${verb}` as Operation, {
      artifact_id: id,
      comment: body(),
      recipients: f.recipient,
      mode: text("mode") ?? "explicit",
    });
    if (verb === "trash" || verb === "restore")
      report(
        result as ArtifactLifecycleResponse,
        ({ event, replayed, notification }) =>
          `${event.event === "trashed" ? "Trashed" : "Restored"} ${event.artifactId}${replayed ? " (already committed)" : ""} · notification ${notification.state}${event.comment ? ` · comment ${event.comment.id}` : ""}`,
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
  throw new Error("Unknown artifact command. Run allgather help.");
}
