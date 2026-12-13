import type {
  DocDetail,
  DocDocumentTarget,
  DocKind,
  DocTarget,
  DocThread,
  Representation,
} from "../../shared/docs.ts";
import type { DocViewSelection } from "./doc-version.ts";
import type { Region } from "./highlights.ts";

export function defaultFileRepresentation(path: string): "source" | "rendered" {
  return /\.(md|markdown)$/i.test(path) ? "rendered" : "source";
}

export function docRepresentation(kind: DocKind, requested?: string | null): Representation {
  if (kind === "diff") return "diff";
  if (kind === "html") return "rendered";
  return requested === "media" ? "media" : requested === "rendered" ? "rendered" : "source";
}

export interface DocLocation extends DocViewSelection {
  threadId: string | null;
}

export function readDocLocation(
  kind: DocKind,
  search: string,
  saved?: DocLocation | null,
): DocLocation {
  const params = new URLSearchParams(search);
  const seq = params.get("version");
  const versionSeq =
    seq && /^[1-9]\d*$/.test(seq) && Number.isSafeInteger(Number(seq)) ? Number(seq) : null;
  const selection = saved?.versionSeq === versionSeq ? saved : null;
  return {
    versionSeq,
    path: selection?.path ?? null,
    representation: docRepresentation(
      kind,
      selection?.representation ?? defaultFileRepresentation(selection?.path ?? ""),
    ),
    threadId: selection?.threadId ?? null,
  };
}

export function docLocationSearch(view: Pick<DocViewSelection, "versionSeq">): string {
  const params = new URLSearchParams();
  if (view.versionSeq !== null) params.set("version", String(view.versionSeq));
  return params.size ? `?${params}` : "";
}

// Only publication/comparison links and navigation preferences belong in the URL.
// A comparison is tied to the workspace version in which it was opened.
export function docWorkspaceSearch(view: DocLocation, previousSearch: string): string {
  const params = new URLSearchParams(docLocationSearch(view));
  const previous = new URLSearchParams(previousSearch);
  if (
    previous.get("compare") &&
    (!previous.has("version") || params.get("version") === previous.get("version"))
  )
    params.set("compare", previous.get("compare")!);
  for (const key of ["library", "lang"]) if (previous.has(key)) params.set(key, previous.get(key)!);
  return params.size ? `?${params}` : "";
}

export function isDocDocumentTarget(target: DocTarget): target is DocDocumentTarget {
  return (
    target.kind === "media" ||
    target.kind === "source" ||
    target.kind === "rendered" ||
    target.kind === "diff"
  );
}

// Only explicit native targets appear in a representation. A thread's original
// target is never inferred from a line/quote in the other representation.
export function visibleDocTargets(
  detail: DocDetail,
  seq: number,
  representation: Representation,
): { threadId: string; target: DocDocumentTarget }[] {
  const placements = new Map<string, DocDocumentTarget[]>();
  for (const placement of detail.placements) {
    const { threadId, target, state } = placement;
    if (state !== "anchored" || target.versionSeq !== seq || target.kind !== representation)
      continue;
    const targets = placements.get(threadId) ?? [];
    targets.push(target);
    placements.set(threadId, targets);
  }
  return detail.threads.flatMap((threads) => {
    const current = threads.anchor?.target;
    if (current && current.versionSeq === seq && current.kind === representation)
      return [{ threadId: threads.id, target: current }];
    const original = threads.target;
    if (
      isDocDocumentTarget(original) &&
      original.versionSeq === seq &&
      original.kind === representation
    )
      return [{ threadId: threads.id, target: original }];
    return (placements.get(threads.id) ?? []).map((target) => ({ threadId: threads.id, target }));
  });
}

export function docMarkerTargets(
  detail: DocDetail,
  seq: number,
  status: DocThread["status"],
): { threadId: string; target: DocDocumentTarget; resolved: boolean }[] {
  const shown = new Set(
    detail.threads.filter((thread) => thread.status === status).map((thread) => thread.id),
  );
  return visibleDocTargets(detail, seq, "rendered").flatMap((marker) =>
    shown.has(marker.threadId) ? [{ ...marker, resolved: status === "resolved" }] : [],
  );
}

export function docRegions(
  detail: DocDetail,
  seq: number,
  representation: Representation,
): Region[] {
  const open = new Set(
    detail.threads.filter((threads) => threads.status === "open").map((threads) => threads.id),
  );
  return visibleDocTargets(detail, seq, representation).flatMap(({ threadId, target }) => {
    if (
      !open.has(threadId) ||
      target.kind === "rendered" ||
      target.kind === "media" ||
      !target.locator
    )
      return [];
    return [
      {
        id: threadId,
        file: target.path,
        start: target.locator.start,
        end: target.locator.end,
        quote: target.locator.quote,
        side: target.kind === "diff" ? target.locator.side : "new",
      },
    ];
  });
}
