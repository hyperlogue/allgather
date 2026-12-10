import { docTargetLabel } from "../../shared/doc-prompt.ts";
import type { DocTarget, DocThread } from "../../shared/docs.ts";
import { mediaTime, wholeMediaBox } from "../../shared/media-target.ts";
import { type AppMessageKey, t } from "./i18n.ts";

export function representationLabel(kind: string) {
  const labels: Record<string, AppMessageKey> = {
    source: "representationToggle.source",
    rendered: "representationToggle.rendered",
    diff: "home.diff",
    media: "common.media",
  };
  return labels[kind] ? t(labels[kind]) : kind;
}

export function targetLabel(
  target: DocTarget,
  latestVersionSeq?: number | null,
  hideVersion = false,
): string {
  if (target.kind === "doc")
    return target.pageBlock ? docTargetLabel(target) : t("docLabels.generalDoc");
  if (target.kind === "doc_summary") return t("docLabels.retiredDocOverview");
  if (target.kind === "version_summary")
    return t("docLabels.versionSummary", { version: target.versionSeq });
  const range =
    target.locator && "start" in target.locator
      ? `:${target.locator.start}-${target.locator.end}${"side" in target.locator ? ` (${t(target.locator.side === "old" ? "docLabels.old" : "docLabels.new")})` : ""}`
      : "";
  const label =
    target.kind === "media"
      ? `${target.path}${target.locator.time === null ? "" : ` · ${mediaTime(target.locator.time)}`} · ${t(wholeMediaBox(target.locator.box) ? "docLabels.fullFrame" : "docLabels.region")}`
      : `${representationLabel(target.kind)} · ${target.path}${range}`;
  if (hideVersion)
    return target.kind === "media"
      ? label
      : target.kind === "rendered" && target.locator?.label
        ? target.locator.label
        : `${target.path}${range}`;
  return target.versionSeq === latestVersionSeq && target.kind !== "media"
    ? `${target.path}${range}`
    : t("docLabels.version", { version: target.versionSeq, target: label });
}

export function hasHistoricalTarget(thread: DocThread): boolean {
  const source = thread.comments[0]?.legacy?.source as { file?: unknown } | undefined;
  return thread.target.kind === "doc" && typeof source?.file === "string" && source.file !== "";
}
export function threadTargetLabel(thread: DocThread): string {
  return hasHistoricalTarget(thread)
    ? t("common.historicalTargetUnavailable")
    : targetLabel(thread.target);
}
