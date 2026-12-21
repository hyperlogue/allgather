import type { DocReanchorGuard, DocThreadAnchor } from "./doc-anchors.ts";

export * from "./doc-anchors.ts";
export type {
  DocGcRequest,
  DocGcResult,
  DocUsage,
  UsageWindow,
} from "./doc-usage.ts";

import type { AttachmentInput, DocAttachment } from "./attachments.ts";
import type { Assignment } from "./contracts.ts";
import type { DocDelivery } from "./doc-delivery.ts";
import type { WorkerSubscription } from "./doc-subscription.ts";

export type {
  DocSearchMatch,
  DocSearchOptions,
  DocSearchResponse,
} from "./doc-search.ts";
// Doc HTTP contract. Content and message targets always name a publication;
// publisher-local paths and live working trees never participate in reads.
export const DOC_KINDS = ["files", "html", "diff", "page"] as const;
export type DocKind = (typeof DOC_KINDS)[number];
export type DocState = "active" | "trashed";
export type Representation = "source" | "rendered" | "diff" | "media";
export type DocActor =
  | {
      role: "human";
      sessionId: null;
    }
  | {
      role: "agent";
      sessionId: string;
    };
export interface AgentSession {
  id: string;
  harness: string | null;
  label: string | null;
  createdAt: string;
}
export interface DocProject {
  id: string;
  name: string | null;
  remoteUrl: string | null;
  createdAt: string;
}
export interface EditDocProjectBody {
  name?: string | null;
  remoteUrl?: string | null;
  // Compare-and-set for backfill; null means the stored remote must be absent.
  expectedRemoteUrl?: string | null;
}
export interface DocStorageUsage {
  attachmentBytes?: number;
  // Distinct original/retained blobs across published versions plus each patch's
  // UTF-8 bytes. Excludes database/filesystem overhead and unpublished content.
  // Shared blobs count toward each referencing doc, not reclaimable space.
  totalBytes: number;
  // Full content footprint of the latest publication, not its incremental cost.
  // Zero before the first publication. Independent of the reader's selection.
  latestVersionBytes: number;
}
export interface Doc {
  // A list projection of the latest committed publication; never nextSeq - 1.
  latestVersion?: Pick<DocVersion, "seq" | "label" | "summary" | "publishedAt"> | null;
  // Opaque backend-local identity. New IDs use Nano ID; historical formats remain
  // valid. IDs carry no ordering guarantee; chronological clients use createdAt.
  id: string;
  kind: DocKind;
  state: DocState;
  projectId: string | null;
  isProjectReadme?: boolean;
  title: string | null;
  tags?: string[];
  meta: Record<string, string>;
  createdBy: DocActor;
  nextSeq: number;
  createdAt: string;
  updatedAt: string;
  trashedAt: string | null;
  purgeAfter: string | null;
  watching: boolean;
  working: boolean;
  // Open threads whose latest message is from an agent; independent of reading.
  unhandledCount: number;
  storage: DocStorageUsage;
  legacy: Record<string, unknown> | null;
}
interface VersionMetadata {
  docId: string;
  seq: number;
  publicationKey: string;
  contentHash: string;
  label: string | null;
  summary: string | null;
  publishedBy: DocActor;
  provenance: Record<string, unknown>;
  createdAt: string;
  publishedAt: string;
}
export type DocVersion = VersionMetadata &
  (
    | {
        kind: "files";
        entrypoint: null;
        fileCount: number;
      }
    // index.md survives in historical versions; new HTML publications require index.html.
    | {
        kind: "html";
        entrypoint: "index.html" | "index.md";
        fileCount: number;
      }
    | {
        kind: "diff" | "page";
        entrypoint: null;
        fileCount: null;
      }
  );
export type DocPublicationResponse = DocVersion & {
  url: string;
  listenerRegistered: boolean;
  listener?: WorkerSubscription;
};
export interface DocFile {
  path: string;
  mediaType: string;
  hash: string;
  byteLength: number;
  renderedHash: string | null;
  rendererRevision: string | null;
}
export interface TextQuote {
  quote: string;
  prefix?: string;
  suffix?: string;
}
export interface SourceLocator {
  start: number;
  end: number;
  // Exact excerpt from within the captured range; it need not cover every line.
  quote: string;
}
// Complete captured lines for a thread target, fetched only on demand.
export interface DocSourceRange {
  docId: string;
  versionSeq: number;
  path: string;
  side: "old" | "new" | null;
  start: number;
  end: number;
  text: string;
}
// Full-height Markdown frames can exceed an ordinary browser window. Keep
// height reports and native viewport evidence within the same layout bound.
export const MAX_RENDERED_HEIGHT = 16000000;
export interface RenderedLocator {
  // CSS selector in the document, or in the last shadow host's open root.
  selector: string;
  // Outer-to-inner host selectors, each scoped to the preceding open root.
  shadowHosts?: string[];
  // Nearest-first parent evidence for Locate fallback. Each selector uses the
  // first shadowDepth hosts above (zero means the document).
  ancestors?: { selector: string; shadowDepth: number }[];
  // Optional human-readable location name; never used to match the element.
  label?: string;
  quote?: string;
  prefix?: string;
  suffix?: string;
  route?: string;
  viewport?: {
    width: number;
    height: number;
  };
}
export interface DiffLocator extends SourceLocator {
  side: "old" | "new";
}
export interface MediaBox {
  // Fractions of the intrinsic frame, excluding letterboxing and player controls.
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface MediaLocator {
  // One navigation instant in seconds, without rounding; null for still images.
  time: number | null;
  box: MediaBox;
  // Present on saved targets. The snapshot is authoritative, seeking is approximate.
  frame?: DocAttachment;
}
export interface DocMediaTarget {
  kind: "media";
  versionSeq: number;
  path: string;
  locator: MediaLocator;
}
export type DocDocumentTarget =
  | DocMediaTarget
  | {
      kind: "source";
      versionSeq: number;
      path: string;
      locator: SourceLocator | null;
    }
  | {
      kind: "rendered";
      versionSeq: number;
      path: string;
      locator: RenderedLocator | null;
    }
  | {
      kind: "diff";
      versionSeq: number;
      path: string;
      locator: DiffLocator | null;
    };
export type DocVersionTarget =
  | DocDocumentTarget
  // Read-only historical target from before description anchoring was retired.
  | {
      kind: "version_summary";
      versionSeq: number;
      locator: TextQuote | null;
    };
export type DocTarget =
  | {
      kind: "doc";
      pageBlock?: { blockId: string; revision?: number; snapshot: number | null };
    }
  // Read-only historical target from before doc overviews were retired.
  | {
      kind: "doc_summary";
      locator: TextQuote | null;
    }
  | DocVersionTarget;
export type DocReferenceContext =
  | {
      versionSeq: null;
      representation: null;
    }
  | {
      versionSeq: number;
      representation: Representation | null;
    };
// References inherit the thread's original evidence unless the comment
// identifies a different published location. Existing saved contexts stay pinned.
export function docReferenceContext(
  target: DocTarget | null | undefined,
  original?: DocTarget,
): DocReferenceContext {
  const location = target ?? original;
  if (location?.kind === "doc" && location.pageBlock?.snapshot)
    return { versionSeq: location.pageBlock.snapshot, representation: null };
  if (!location || !("versionSeq" in location)) return { versionSeq: null, representation: null };
  return {
    versionSeq: location.versionSeq,
    representation: location.kind === "version_summary" ? null : location.kind,
  };
}
export interface DocClaim {
  threadId: string;
  sessionId: string;
  claimedAt: string;
  renewedAt: string;
  expiresAt: string;
}
export interface DocComment {
  attachments?: DocAttachment[];
  id: string;
  threadId: string | null;
  docId: string;
  author: DocActor;
  body: string;
  context: DocReferenceContext;
  target: DocVersionTarget | null;
  legacy: Record<string, unknown> | null;
  createdAt: string;
  sentAt: string | null;
}
export interface DocThread {
  // Optional for older saved snapshots; current server reads always include it.
  anchor?: DocThreadAnchor | null;
  id: string;
  docId: string;
  status: "open" | "resolved";
  target: DocTarget;
  createdAt: string;
  updatedAt: string;
  statusUnsent: boolean;
  // Ordered messages, beginning with the opening Comment. Never empty.
  comments: DocComment[];
  claim: DocClaim | null;
}
export interface DocPlacement {
  threadId: string;
  docId: string;
  target: DocDocumentTarget;
  state: "anchored" | "unplaced" | "ambiguous";
  createdAt: string;
  updatedAt: string;
}
export interface DocLifecycleEvent {
  id: string;
  seq: number;
  docId: string;
  event: "trashed" | "restored";
  operationKey: string;
  actor: DocActor;
  comment: DocComment | null;
  createdAt: string;
}
export interface DocumentWorkLink {
  id: string;
  label: string;
  kind: "task" | "doc_thread";
  deleted: boolean;
}
export type DocReview = {
  taskId: string;
  docId: string;
  assignee: Assignment;
  status: "open" | "approved";
  label?: string;
};
export interface DocDetail extends Doc {
  reviewActivity?: { sessionId: string; threadIds: string[] }[];
  pageRevisions?: { current: number; saved: number | null };
  delivery?: DocDelivery | null;
  ownerReviews?: { taskId: string; docId: string }[];
  reviews?: DocReview[];
  openWork?: DocumentWorkLink[];
  originalWork?: DocumentWorkLink[];
  trashRetentionDays: number;
  // Optional cursor for bounded incremental reads; invalid after server restart.
  syncCursor?: string;
  versions: DocVersion[];
  threads: DocThread[];
  placements: DocPlacement[];
  events: DocLifecycleEvent[];
  // Current labels only for sessions referenced by this doc. Older saved
  // client snapshots may omit these; absent/unnamed entries display their ID.
  agentLabels?: Record<string, string | null>;
}
export function docAgentIds(detail: DocDetail): string[] {
  return [
    ...new Set(
      [
        detail.createdBy.sessionId,
        ...(detail.reviewActivity ?? []).map((review) => review.sessionId),
        ...detail.versions.map((version) => version.publishedBy.sessionId),
        ...detail.events.map((event) => event.actor.sessionId),
        ...detail.threads.flatMap((threads) => [
          threads.comments[0]!.author.sessionId,
          threads.anchor?.actor.sessionId ?? null,
          threads.claim?.sessionId,
          ...threads.comments.slice(1).map((comment) => comment.author.sessionId),
        ]),
      ].filter((id): id is string => typeof id === "string"),
    ),
  ].sort();
}
export interface CreateDocBody {
  kind: DocKind;
  actor: DocActor;
  projectId?: string | null;
  remoteUrl?: string | null;
  title?: string | null;
  meta?: Record<string, string>;
}
export interface EditDocBody {
  title?: string | null;
  meta?: Record<string, string>;
}
export interface DocSource {
  docId: string;
  versionSeq: number;
  path: string;
  hash: string;
  byteLength: number;
  mediaType: string;
  kind: "text" | "binary" | "oversize";
  language: string | null;
  lines: {
    lineNo: number;
    text: string;
    html: string;
  }[];
}
// Binary-safe transfer. The version owns the complete path membership. Missing
// members are absent from this version; reads never fall back to its predecessor.
export type PublicationFile = { path: string; mediaType: string } & (
  | { base64: string }
  | { parts: string[] }
);
export interface DocUpload {
  hash: string;
  byteLength: number;
  expiresAt: string;
}
export interface PublishDocBody {
  listen?: boolean;
  expectedSeq: number;
  publicationKey: string;
  actor: DocActor;
  label?: string | null;
  summary?: string | null;
  provenance?: Record<string, unknown>;
  content:
    | {
        kind: "files";
        files: PublicationFile[];
      }
    | {
        kind: "html";
        files: PublicationFile[];
      }
    | {
        kind: "diff";
        patch: string;
      };
}
export interface CreateDocThreadBody {
  mediaSnapshot?: AttachmentInput;
  operationKey?: string;
  attachments?: AttachmentInput[];
  actor: DocActor;
  body: string;
  target: DocTarget;
}
export type DocCommentResult = DocComment & { threadResolved?: true };
export interface CreateDocCommentBody {
  resolve?: boolean;
  reanchor?: DocReanchorGuard;
  mediaSnapshot?: AttachmentInput;
  operationKey?: string;
  attachments?: AttachmentInput[];
  actor: DocActor;
  body: string;
  target?: DocVersionTarget | null;
}
export interface EditDocThreadBody {
  attachments?: AttachmentInput[];
  actor: DocActor;
  body?: string;
  status?: "open" | "resolved";
}
export interface EditDocCommentBody {
  attachments?: AttachmentInput[];
  actor: DocActor;
  body: string;
}
export function isUnhandledDocThread(thread: DocThread): boolean {
  return thread.status === "open" && thread.comments.at(-1)!.author.role === "agent";
}
export function hasUnsentDocThread(thread: DocThread): boolean {
  return (
    (thread.comments[0]!.author.role === "human" &&
      thread.comments[0]!.sentAt === null &&
      thread.status === "open") ||
    thread.statusUnsent ||
    thread.comments
      .slice(1)
      .some((comment) => comment.author.role === "human" && comment.sentAt === null)
  );
}
export interface DocLifecycleBody {
  actor: DocActor;
  operationKey: string;
  event: "trashed" | "restored";
  comment?: { body: string };
}
export const DOC_BULK_TRASH_LIMIT = 100;
export interface DocBulkTrashBody {
  actor: DocActor;
  items: { id: string; operationKey: string }[];
  comment?: { body: string };
}
export type DocBulkTrashResult =
  | {
      id: string;
      state: "trashed";
      eventId: string;
      replayed: boolean;
      notification: DocLifecycleResponse["notification"];
    }
  | { id: string; state: "skipped"; reason: "already_trashed" }
  | { id: string; state: "failed"; status: number; error: string };
export interface DocBulkTrashResponse {
  results: DocBulkTrashResult[];
}
export type DocStreamEvent =
  | {
      type: "doc-updated";
      docId: string;
    }
  | {
      type: "doc-deleted";
      docId: string;
    }
  | {
      type: "version-published";
      docId: string;
      seq: number;
    }
  | {
      type: "threads-updated";
      docId: string;
      threadId: string;
    }
  | {
      type: "presence-changed";
      docId: string;
    }
  | {
      type: "submitted";
      docId: string;
    }
  | {
      type: "lifecycle";
      docId: string;
      event: DocLifecycleEvent;
    }
  | {
      type: "superseded";
      docId: string;
    };
export const DOC_WATCH_EXIT = { trashed: 0, comments: 10, timeout: 2, busy: 4 } as const;
export interface DocWatcher {
  connectionState?: "connected" | "disconnected" | "failed";
  error?: string | null;
  listenerId?: string;
  id: string;
  kind: "watch" | "listen";
  actor: DocActor;
  connectedAt: string;
  mode?: "fallback" | "explicit";
  label?: string | null;
}
export interface DocNudge {
  id: string;
  docId: string;
  title: string | null;
  event: "submitted" | "trashed";
  versionSeq?: number;
  lifecycleEventId: string | null;
  comment: (Pick<DocComment, "id" | "body"> & { truncated?: boolean }) | null;
}
export type DocDeliveryState = "sent" | "queued";
export type DocNotification =
  | {
      state: "none" | DocDeliveryState | "not_repeated";
    }
  | {
      state: "failed";
      error: string;
    };
export interface DocLifecycleResponse {
  event: DocLifecycleEvent;
  replayed: boolean;
  notification: DocNotification;
}
export type DocWatchResult =
  | {
      result: "trashed";
      versionSeq?: number | null;
      event: DocLifecycleEvent | null;
    }
  | {
      batchId?: string;
      result: "comments" | "timeout" | "cancelled" | "superseded" | "deleted";
    };
export interface DocCommentAcknowledgment {
  threads?: string[];
  expectedFingerprint: string;
}
export interface DocCommentRead {
  attachments?: DocAttachment[];
  text: string;
  itemCount: number;
}
export interface DocCommentSnapshot extends DocCommentRead {
  acknowledgment: DocCommentAcknowledgment;
}
export interface DocCommentAcknowledged {
  acknowledgedCount: number;
}
// Compatible retains restrictive headers without requiring verified network
// enforcement. The browser must obtain risk consent before choosing this mode.
export type DocPreviewNetwork = "blocked" | "compatible" | "external";
export interface DocPreviewContext {
  id: string;
  docId: string;
  versionSeq: number;
  origin: string;
  resourceRoot: string;
  documentUrl: string;
  gateUrl: string;
  enterUrl: string;
  presentation: "document" | "media";
  network: DocPreviewNetwork;
}
export function docMediaKind(mediaType: string): "image" | "audio" | "video" | null {
  const kind = mediaType.split("/")[0];
  return kind === "image" || kind === "audio" || kind === "video" ? kind : null;
}

// One product tour per backend installation, shared by all browsers.
export interface OnboardingState {
  status: "new" | "skipped" | "completed";
  updatedAt: string | null;
}
export interface UpdateOnboardingBody {
  status: "skipped" | "completed";
}
