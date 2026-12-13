import type { DocSource } from "../shared/docs.ts";
import { docEntityTag, docJsonResponse } from "./doc-http.ts";
import type { StoredResource } from "./doc-resources.ts";
import type { DocStore } from "./doc-store.ts";
import { escapeHtml, highlightToLines, langForPath } from "./highlight.ts";

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

// Bump when source serialization or highlighting changes. Theme is in the key.
const SOURCE_REVISION = 3;

export function docSourceResponse(
  store: DocStore,
  request: Request,
  id: string,
  seq: number,
  path: string,
  theme?: string,
): Promise<Response> {
  // Membership (and route authentication) must precede conditional responses.
  const file = store.resource(id, seq, path);
  const etag = docEntityTag(
    "source",
    SOURCE_REVISION,
    id,
    seq,
    path,
    file.hash,
    file.mediaType,
    theme,
  );
  return docJsonResponse(request, () => docSource(file, id, seq, path, theme), etag);
}

// Highlight published input only. Rendered Markdown/HTML lives in the isolated
// preview and never arrives as executable markup inside this source response.
async function docSource(
  file: StoredResource,
  id: string,
  seq: number,
  path: string,
  theme?: string,
): Promise<DocSource> {
  const result: DocSource = {
    docId: id,
    versionSeq: seq,
    path,
    hash: file.hash,
    byteLength: file.byteLength,
    mediaType: file.mediaType,
    kind: "text",
    language: null,
    lines: [],
  };
  if (file.byteLength > MAX_SOURCE_BYTES) return { ...result, kind: "oversize" };
  const bytes = await file.read();
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (source.includes("\0")) return { ...result, kind: "binary" };
  } catch {
    return { ...result, kind: "binary" };
  }
  source = source.replaceAll("\r\n", "\n");
  const language = langForPath(path);
  const highlighted = await highlightToLines(source, language, file.hash, theme);
  const lines = source.split("\n");
  if (source.endsWith("\n")) lines.pop();
  return {
    ...result,
    language,
    lines: lines.map((text, i) => ({
      lineNo: i + 1,
      text,
      html: highlighted[i] ?? escapeHtml(text),
    })),
  };
}
