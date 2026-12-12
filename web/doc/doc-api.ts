import { type AttachmentInput, attachmentPath } from "../../shared/attachments.ts";
import { DocClient, docApiPath, threadApiPath } from "../../shared/doc-client.ts";
import type { DocDelivery } from "../../shared/doc-delivery.ts";
import type { DiffFileChange, DiffLine } from "../../shared/doc-presentation.ts";
import type {
  CreateDocCommentBody,
  Doc,
  DocActor,
  DocAnchorResolution,
  DocBulkTrashBody,
  DocBulkTrashResponse,
  DocComment,
  DocDetail,
  DocFile,
  DocLifecycleBody,
  DocLifecycleResponse,
  DocNotification,
  DocPreviewContext,
  DocPreviewNetwork,
  DocSource,
  DocTarget,
  DocThread,
  DocVersion,
  DocWatcher,
  EditDocBody,
  EditDocThreadBody,
} from "../../shared/docs.ts";
import { applicationFetch } from "./application-fetch.ts";

export const HUMAN_ACTOR: DocActor = { role: "human", sessionId: null };
const client = () =>
  new DocClient({
    url: location.origin,
    fetch: applicationFetch,
  });
const versionPath = (id: string, seq: number) => `${docApiPath(id)}/versions/${seq}`;
const query = (values: Record<string, string | number | undefined>) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    if (value !== undefined) params.set(key, String(value));
  return `?${params}`;
};
const resourcePath = (id: string, seq: number, path: string) =>
  `${versionPath(id, seq)}/resource${query({ path })}`;

// HTTP adapter for the doc workspace.
export const docApi = {
  detail: (id: string, signal?: AbortSignal) =>
    client().json<DocDetail & { delivery?: DocDelivery | null }>(
      "GET",
      docApiPath(id),
      undefined,
      signal,
    ),
  anchorResolution: (id: string, seq: number, signal?: AbortSignal) =>
    client().json<DocAnchorResolution>(
      "GET",
      `${threadApiPath(id)}/anchor-resolution?version=${seq}`,
      undefined,
      signal,
    ),
  versions: (id: string) => client().json<DocVersion[]>("GET", `${docApiPath(id)}/versions`),
  files: (id: string, seq: number) =>
    client().json<DocFile[]>("GET", `${versionPath(id, seq)}/files`),
  source: (id: string, seq: number, path: string, theme?: string) =>
    client().json<DocSource>("GET", `${versionPath(id, seq)}/source${query({ path, theme })}`),
  diff: (id: string, seq: number, theme?: string) =>
    client().json<DiffFileChange[]>("GET", `${versionPath(id, seq)}/diff${query({ theme })}`),
  context: (id: string, seq: number, path: string, start: number, end: number, theme?: string) =>
    client().json<{ path: string; lines: DiffLine[] }>(
      "GET",
      `${versionPath(id, seq)}/diff-context${query({ path, start, end, theme })}`,
    ),
  edit: (id: string, body: EditDocBody) => client().json<Doc>("PATCH", docApiPath(id), body),
  delete: (id: string) => client().json<{ ok: boolean }>("DELETE", docApiPath(id)),
  addThread: (
    id: string,
    body: string,
    target: DocTarget,
    options: {
      attachments?: AttachmentInput[];
      operationKey?: string;
      mediaSnapshot?: AttachmentInput;
    } = {},
  ) =>
    client().json<DocThread>("POST", `${docApiPath(id)}/threads`, {
      actor: HUMAN_ACTOR,
      body,
      target,
      ...options,
    }),
  editThread: (id: string, body: Omit<EditDocThreadBody, "actor">) =>
    client().json<DocThread>("PATCH", threadApiPath(id), {
      ...body,
      actor: HUMAN_ACTOR,
    }),
  deleteThread: (id: string) =>
    client().json<{ ok: boolean }>("DELETE", threadApiPath(id), { actor: HUMAN_ACTOR }),
  comment: (id: string, body: Omit<CreateDocCommentBody, "actor">) =>
    client().json<DocComment>("POST", `${threadApiPath(id)}/comments`, {
      ...body,
      actor: HUMAN_ACTOR,
    }),
  editComment: (id: string, body: string, attachments?: AttachmentInput[]) =>
    client().json<DocComment>("PATCH", `/api/comments/${encodeURIComponent(id)}`, {
      actor: HUMAN_ACTOR,
      body,
      attachments,
    }),
  attachment: (docId: string, id: string) => client().request("GET", attachmentPath(docId, id)),
  keepLatest: (
    id: string,
    expectedSeq: number,
    operationKey: string,
    comment: string,
    expectedRevision?: number,
    snapshotCurrent = false,
  ) =>
    client().json<DocLifecycleResponse & { replacementId: string }>(
      "POST",
      `${docApiPath(id)}/keep-latest`,
      { expectedSeq, operationKey, comment, expectedRevision, snapshotCurrent },
    ),
  bulkTrash: (body: Omit<DocBulkTrashBody, "actor">) =>
    client().json<DocBulkTrashResponse>("POST", "/api/docs/trash", {
      ...body,
      actor: HUMAN_ACTOR,
    }),
  lifecycle: (id: string, body: Omit<DocLifecycleBody, "actor">) =>
    client().json<DocLifecycleResponse>("POST", `${docApiPath(id)}/lifecycle`, {
      ...body,
      actor: HUMAN_ACTOR,
    }),
  watchers: (id: string) => client().json<DocWatcher[]>("GET", `${docApiPath(id)}/watchers`),
  submit: (id: string) =>
    client().json<{ notification: DocNotification }>("POST", `${docApiPath(id)}/submit`),
  viewed: (id: string) => client().json<string[]>("GET", `${docApiPath(id)}/viewed`),
  setViewed: (id: string, key: string, viewed: boolean) =>
    client().json("PUT", `${docApiPath(id)}/viewed`, { key, viewed }),
  download: (id: string, seq: number, path: string, signal?: AbortSignal) =>
    client().request("GET", resourcePath(id, seq, path), undefined, signal),
  // Native downloads and video requests carry the browser session cookie and
  // can seek with Range. Never put API credentials or preview capabilities here.
  downloadUrl: (id: string, seq: number, path: string) => resourcePath(id, seq, path),
  videoUrl: async (id: string, seq: number, path: string): Promise<string> =>
    resourcePath(id, seq, path),
  createPreview: (id: string, seq: number, path: string, network: DocPreviewNetwork = "blocked") =>
    client().json<DocPreviewContext>("POST", `${versionPath(id, seq)}/previews`, {
      path,
      network,
    }),
};
