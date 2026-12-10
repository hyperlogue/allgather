import type { DocKind, DocTarget, DocVersion, Representation } from "../../shared/docs.ts";

export interface DocViewSelection {
  // Null follows the latest publication. Explicit historical choices never move
  // just because a publication arrives or a reference cannot be found.
  versionSeq: number | null;
  path: string | null;
  representation: Representation;
}

export function selectedDocVersion(versions: DocVersion[], seq: number | null): DocVersion | null {
  return seq === null
    ? (versions.at(-1) ?? null)
    : (versions.find((version) => version.seq === seq) ?? null);
}

export function stepDocVersion(
  versions: DocVersion[],
  seq: number | null,
  direction: -1 | 1,
): number | null {
  const current = selectedDocVersion(versions, seq);
  if (!current) return seq;
  const at = versions.indexOf(current);
  return versions[Math.max(0, Math.min(versions.length - 1, at + direction))].seq;
}

export function docViewForTarget(
  kind: DocKind,
  target: DocTarget,
  current: DocViewSelection,
): DocViewSelection {
  if (target.kind === "doc" && target.pageBlock)
    return { ...current, versionSeq: target.pageBlock.snapshot };
  if (target.kind === "doc" || target.kind === "doc_summary") return current;
  if (target.kind === "version_summary")
    return {
      versionSeq: target.versionSeq,
      path: null,
      representation: kind === "html" ? "rendered" : kind === "diff" ? "diff" : "source",
    };
  return { versionSeq: target.versionSeq, path: target.path, representation: target.kind };
}
