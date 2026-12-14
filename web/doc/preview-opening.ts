import type { DocPreviewContext, DocPreviewNetwork } from "../../shared/docs.ts";

export type OpenPreview = (
  id: string,
  seq: number,
  path: string,
  network: DocPreviewNetwork,
) => Promise<DocPreviewContext>;

export function prepareHtmlPreview(
  open: OpenPreview,
  id: string,
  seq: number,
  network: "blocked" | "compatible",
): OpenPreview {
  const started = Date.now();
  let pending: Promise<DocPreviewContext | null> | null = open(
    id,
    seq,
    "index.html",
    network,
  ).catch(() => null);
  return async (doc, version, path, mode) => {
    const first = pending;
    pending = null;
    if (first && doc === id && version === seq && path === "index.html" && mode === network) {
      const preview = await first;
      if (preview && Date.now() - started < 30_000) return preview;
    }
    return open(doc, version, path, mode);
  };
}
