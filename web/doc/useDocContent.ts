import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { PatchDiff } from "../../shared/doc-presentation.ts";
import type { DocDetail, DocFile, DocReferenceContext, DocThread } from "../../shared/docs.ts";
import type { FetchContext } from "./components/DiffView.tsx";
import {
  defaultFileRepresentation,
  docMarkerTargets,
  docRegions,
  readDocLocation,
} from "./doc-navigation.ts";
import { type DocPageData, useDocClient } from "./doc-ui-context.tsx";
import { type DocViewSelection, selectedDocVersion } from "./doc-version.ts";
import { compareFilePaths } from "./file-order.ts";
import { useTranslation } from "./i18n.ts";
import { useSyntaxTheme } from "./settings.ts";
import { useDocViewed } from "./useDocViewed.ts";
import { diffViewedKey, fileViewedKey } from "./viewed.ts";

const filesInTreeOrder = (files: DocFile[]) =>
  files.toSorted((left, right) => compareFilePaths(left.path, right.path));

export function docFilesQuery(
  data: Pick<DocPageData, "files">,
  id: string,
  seq: number | undefined,
) {
  return {
    queryKey: ["doc-files", id, seq],
    queryFn: seq === undefined ? undefined : () => data.files(id, seq),
    staleTime: Infinity,
  };
}

export function prefetchDocFiles(
  client: QueryClient,
  data: Pick<DocPageData, "files">,
  id: string,
  kind: string | null,
  latest: number,
  search: string,
) {
  if (kind !== "files" && kind !== "html") return;
  const seq = readDocLocation(kind, search).versionSeq ?? latest;
  if (Number.isSafeInteger(seq) && seq > 0)
    return client.prefetchQuery(docFilesQuery(data, id, seq));
}

// All content reads are keyed by the publication and representation. Metadata
// invalidation never replaces immutable source, patch, or retained document bytes.
export function useDocContent(
  detail: DocDetail,
  view: DocViewSelection,
  onReadError: (message: string) => void,
  markerStatus: DocThread["status"] = "open",
) {
  const { t } = useTranslation();
  const docApi = useDocClient();
  const version = selectedDocVersion(detail.versions, view.versionSeq);
  const latest = detail.versions.at(-1);
  const theme = useSyntaxTheme();
  const viewed = useDocViewed(detail.id);
  const filesQuery = useQuery({
    ...docFilesQuery(docApi, detail.id, version?.seq),
    enabled: !!version && (detail.kind === "files" || detail.kind === "html"),
    select: detail.kind === "files" ? filesInTreeOrder : undefined,
  });
  const diffQuery = useQuery({
    queryKey: ["doc-diff", detail.id, version?.seq, theme],
    queryFn: () => docApi.diff(detail.id, version!.seq, theme),
    enabled: !!version && detail.kind === "diff",
    staleTime: Infinity,
  });
  const files = filesQuery.data;
  const paths = useMemo(
    () =>
      detail.kind === "diff"
        ? (diffQuery.data ?? []).map((file) => file.path)
        : (files ?? []).map((file) => file.path),
    [detail.kind, diffQuery.data, files],
  );
  const membershipReady = detail.kind === "diff" ? !!diffQuery.data : !!files;
  const path =
    (view.path && (!membershipReady || paths.includes(view.path)) ? view.path : null) ??
    (version?.kind === "html" ? version.entrypoint : paths[0]) ??
    null;
  const file = files?.find((file) => file.path === path);
  // The published entrypoint is already authoritative in version metadata.
  // Start its gate alongside the manifest; PreviewSession still waits for the
  // manifest before loading bytes or accepting the document's bridge.
  const canRender =
    (!!file && (!!file.renderedHash || file.mediaType.split(";")[0] === "text/html")) ||
    (filesQuery.isPending && version?.kind === "html" && path === version.entrypoint);
  const representation =
    detail.kind === "files" && !view.path
      ? defaultFileRepresentation(path ?? "")
      : view.representation;
  const context = useMemo<DocReferenceContext>(
    () =>
      version && (detail.kind !== "page" || view.versionSeq !== null)
        ? {
            versionSeq: version.seq,
            representation: detail.kind === "page" ? null : representation,
          }
        : { versionSeq: null, representation: null },
    [version, representation, detail.kind, view.versionSeq],
  );
  const renamedPaths = useMemo(() => {
    const names = new Map<string, string>();
    for (const file of diffQuery.data ?? []) {
      if (file.oldPath && !names.has(file.oldPath)) names.set(file.oldPath, file.path);
    }
    return names;
  }, [diffQuery.data]);
  const regions = useMemo(
    () =>
      version
        ? docRegions(
            detail,
            version.seq,
            detail.kind === "files" ? "source" : view.representation,
          ).map((region) => ({
            ...region,
            file: renamedPaths.get(region.file) ?? region.file,
          }))
        : [],
    [detail, version, view.representation, renamedPaths],
  );
  const renderedTargets = useMemo(
    () => (version ? docMarkerTargets(detail, version.seq, markerStatus) : []),
    [detail, version, markerStatus],
  );
  const viewedPaths = useMemo(() => {
    const seen = new Set<string>();
    if (detail.kind === "diff" && version) {
      for (const path of paths)
        if (viewed.isViewed(diffViewedKey(version.seq, path))) seen.add(path);
    } else {
      for (const file of files ?? [])
        if (viewed.isViewed(fileViewedKey(file.path, file.hash))) seen.add(file.path);
    }
    return seen;
  }, [paths, files, detail.kind, version, viewed.isViewed]);
  const patch = useMemo<PatchDiff | null>(
    () => (version && diffQuery.data ? { seq: version.seq, files: diffQuery.data } : null),
    [version, diffQuery.data],
  );
  const fetchContext = useCallback<FetchContext>(
    async (path, start, end) => {
      if (!version) return null;
      try {
        return (await docApi.context(detail.id, version.seq, path, start, end, theme)).lines;
      } catch (error) {
        onReadError(
          error instanceof Error ? error.message : t("useDocContent.couldNotReadCapturedContext"),
        );
        return null;
      }
    },
    [detail.id, version, theme, onReadError, docApi.context, t],
  );

  return {
    version,
    latest,
    theme,
    viewed,
    filesQuery,
    diffQuery,
    paths,
    path,
    file,
    canRender,
    context,
    regions,
    renderedTargets,
    viewedPaths,
    patch,
    fetchContext,
  };
}
