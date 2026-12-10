import type { AttachmentInput } from "./attachments.ts";
import type { DocActor, DocDocumentTarget, DocTarget, DocThread, RenderedLocator } from "./docs.ts";

// Moving a thread never edits its original quotation. Source/diff matching
// evidence is prepared from retained destination bytes by the backend.
export type DocAnchorDestination =
  | {
      kind: "source";
      versionSeq: number;
      path: string;
      locator: { start: number; end: number } | null;
    }
  | {
      kind: "diff";
      versionSeq: number;
      path: string;
      locator: { start: number; end: number; side: "old" | "new" } | null;
    }
  | {
      kind: "rendered";
      versionSeq: number;
      path: string;
      locator: Omit<RenderedLocator, "quote" | "prefix" | "suffix"> | null;
    }
  | Extract<DocDocumentTarget, { kind: "media" }>;

export interface DocThreadAnchor {
  target: DocDocumentTarget;
  revision: number;
  actor: DocActor;
  createdAt: string;
  updatedAt: string;
}
export interface DocReanchorGuard {
  expectedSeq: number;
  expectedAnchorRevision: number;
}
export interface DocReanchorBody {
  actor: DocActor;
  expectedSeq: number;
  operationKey: string;
  items: {
    threadId: string;
    expectedAnchorRevision: number;
    target: DocAnchorDestination;
    mediaSnapshot?: AttachmentInput;
  }[];
}
export interface DocReanchorResult {
  operationKey: string;
  results: { threadId: string; revision: number; changed: boolean }[];
}
export interface DocAnchorResolution {
  threadId: string;
  anchorRevision: number;
  versionSeq: number;
  state: "anchored" | "ambiguous" | "unplaced" | "runtime-required";
  target: DocDocumentTarget | null;
}
export function currentThreadTarget(thread: DocThread): DocTarget {
  return thread.anchor?.target ?? thread.target;
}
