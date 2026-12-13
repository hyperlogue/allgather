import {
  DocError,
  optionalText,
  requireDocPath,
  requireObject,
  requireSequence,
  requireString,
} from "../shared/doc-validation.ts";
import type {
  DiffLocator,
  DocKind,
  DocSourceRange,
  DocTarget,
  RenderedLocator,
  Representation,
  SourceLocator,
  TextQuote,
} from "../shared/docs.ts";
import { MAX_RENDERED_HEIGHT } from "../shared/docs.ts";
import { animatedImage, FULL_MEDIA_BOX, targetableMedia } from "../shared/media-target.ts";
import { parseUnifiedDiff } from "../shared/patch-parser.ts";
import { normalizeRenderedText } from "../shared/rendered-text.ts";
import type { DocStore } from "./doc-store.ts";

export const TARGET_LIMITS = {
  quote: 16_384,
  lines: 100,
  selector: 4096,
  shadowHosts: 16,
  ancestors: 16,
  context: 512,
  label: 200,
} as const;

function requireRepresentation(kind: DocKind, value: unknown): Representation {
  if (
    (kind === "files" && (value === "source" || value === "rendered" || value === "media")) ||
    (kind === "html" && value === "rendered") ||
    (kind === "diff" && value === "diff")
  )
    return value;
  throw new DocError("Representation is incompatible with this doc kind");
}

function nativeQuote(value: unknown): TextQuote {
  const body = requireObject(value, "Text quote");
  const quote = normalizeRenderedText(requireString(body.quote, "quote", TARGET_LIMITS.quote));
  const prefix = optionalText(body.prefix, "prefix", TARGET_LIMITS.context);
  const suffix = optionalText(body.suffix, "suffix", TARGET_LIMITS.context);
  return {
    quote,
    ...(prefix === null ? {} : { prefix: normalizeRenderedText(prefix) }),
    ...(suffix === null ? {} : { suffix: normalizeRenderedText(suffix) }),
  };
}

function sourceLocator(value: unknown): SourceLocator {
  const locator = requireObject(value, "Source locator");
  const start = requireSequence(locator.start);
  const end = requireSequence(locator.end);
  if (end < start || end - start >= TARGET_LIMITS.lines)
    throw new DocError("Invalid target line range");
  return {
    start,
    end,
    quote: requireString(locator.quote, "quote", TARGET_LIMITS.quote).replaceAll("\r\n", "\n"),
  };
}

function renderedLocator(value: unknown): RenderedLocator {
  const locator = requireObject(value, "Rendered locator");
  const selector = requireString(locator.selector, "selector", TARGET_LIMITS.selector);
  let shadowHosts: string[] | undefined;
  if (locator.shadowHosts !== undefined) {
    if (
      !Array.isArray(locator.shadowHosts) ||
      !locator.shadowHosts.length ||
      locator.shadowHosts.length > TARGET_LIMITS.shadowHosts
    )
      throw new DocError("shadowHosts must contain 1–16 host selectors");
    shadowHosts = locator.shadowHosts.map((host) =>
      requireString(host, "shadowHosts selector", TARGET_LIMITS.selector),
    );
  }
  let ancestors: RenderedLocator["ancestors"];
  if (locator.ancestors !== undefined) {
    if (
      !Array.isArray(locator.ancestors) ||
      !locator.ancestors.length ||
      locator.ancestors.length > TARGET_LIMITS.ancestors
    )
      throw new DocError("ancestors must contain 1–16 parent selectors");
    let depth = shadowHosts?.length ?? 0;
    ancestors = locator.ancestors.map((value) => {
      const ancestor = requireObject(value, "ancestors entry");
      const selector = requireString(
        ancestor.selector,
        "ancestors selector",
        TARGET_LIMITS.selector,
      );
      const shadowDepth = ancestor.shadowDepth;
      if (
        typeof shadowDepth !== "number" ||
        !Number.isInteger(shadowDepth) ||
        shadowDepth < 0 ||
        shadowDepth > depth
      )
        throw new DocError("ancestors must use outward prefixes of shadowHosts");
      depth = shadowDepth;
      return { selector, shadowDepth };
    });
  }
  const label =
    locator.label === undefined
      ? undefined
      : normalizeRenderedText(requireString(locator.label, "label", TARGET_LIMITS.label));
  const text = locator.quote === undefined ? {} : nativeQuote(locator);
  const route = optionalText(locator.route, "route", 2048);
  if (route !== null && !/^[?#]/.test(route)) {
    throw new DocError("Rendered route must be a document-local query or fragment");
  }
  let viewport: RenderedLocator["viewport"];
  if (locator.viewport !== undefined) {
    const size = requireObject(locator.viewport, "viewport");
    const width = size.width;
    const height = size.height;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      width > 100_000 ||
      height > MAX_RENDERED_HEIGHT
    ) {
      throw new DocError("Invalid rendered viewport");
    }
    viewport = { width, height };
  }
  return {
    selector,
    ...(shadowHosts ? { shadowHosts } : {}),
    ...(ancestors ? { ancestors } : {}),
    ...(label === undefined ? {} : { label }),
    ...text,
    ...(route === null ? {} : { route }),
    ...(viewport ? { viewport } : {}),
  };
}

function checkSourceQuote(lines: string[], locator: SourceLocator): void {
  if (
    lines.length !== locator.end - locator.start + 1 ||
    !lines.join("\n").includes(locator.quote)
  ) {
    throw new DocError("Quote and range must match the selected version's captured source");
  }
}

// Version and representation are explicit on every target and comment context.
// Source/diff validation uses retained bytes; a dynamic rendered DOM supplies
// native evidence without being reverse-mapped into an invented source range.
export class DocTargets {
  constructor(private readonly docs: DocStore) {}

  async target(id: string, value: unknown, allowMissingDocument = false): Promise<DocTarget> {
    const target = requireObject(value, "Target");
    const doc = this.docs.header(id);
    if (target.kind === "doc") {
      if (target.pageBlock === undefined) return { kind: "doc" };
      const block = requireObject(target.pageBlock, "Page block");
      return {
        kind: "doc",
        pageBlock: this.docs.pages.blockAnchor(
          id,
          requireString(block.blockId, "blockId", 256),
          block.snapshot == null ? undefined : requireSequence(block.snapshot),
        ),
      };
    }
    if (target.kind === "doc_summary")
      throw new DocError("Doc overview targets are read-only historical evidence");
    if (target.kind === "version_summary")
      throw new DocError("Version description targets are read-only historical evidence");
    const versionSeq = requireSequence(target.versionSeq);
    this.docs.version(id, versionSeq);
    const kind = requireRepresentation(doc.kind, target.kind);
    const path = requireDocPath(target.path);
    if (kind === "media") {
      const file = this.docs.file(id, versionSeq, path);
      const media = targetableMedia(file.mediaType);
      if (
        !media ||
        (media === "image" &&
          animatedImage(await this.docs.readFile(id, versionSeq, path), file.mediaType))
      )
        throw new DocError("Media targets require a video or a static PNG, JPEG, or WebP image");
      const locator = requireObject(target.locator, "Media locator");
      const time = locator.time;
      if (
        media === "image"
          ? time !== null
          : typeof time !== "number" || !Number.isFinite(time) || time < 0 || time > 86400 * 365
      )
        throw new DocError("Use one finite timestamp in seconds for video and null for an image");
      const box =
        locator.box === undefined ? FULL_MEDIA_BOX : requireObject(locator.box, "Media box");
      const { x, y, width, height } = box;
      if (
        ![x, y, width, height].every(
          (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1,
        ) ||
        !(Number(width) > 0) ||
        !(Number(height) > 0) ||
        Number(x) + Number(width) > 1.000000001 ||
        Number(y) + Number(height) > 1.000000001
      )
        throw new DocError(
          "Media box must be a nonempty rectangle within the intrinsic frame, normalized to 0–1",
        );
      return {
        kind,
        versionSeq,
        path,
        locator: {
          time: time as number | null,
          box: { x: x as number, y: y as number, width: width as number, height: height as number },
        },
      };
    }
    if (allowMissingDocument && target.locator === null) {
      return { kind, versionSeq, path, locator: null };
    }
    if (kind === "diff") {
      if (target.locator === null) {
        const found = parseUnifiedDiff(this.docs.patch(id, versionSeq)).some(
          (file) => file.path === path || file.oldPath === path,
        );
        if (!found) throw new DocError("Target file is absent from this patch");
        return { kind, versionSeq, path, locator: null };
      }
      const input = requireObject(target.locator, "Diff locator");
      if (input.side !== "old" && input.side !== "new")
        throw new DocError("Diff locator requires an explicit old or new side");
      const locator: DiffLocator = { ...sourceLocator(input), side: input.side };
      await this.sourceRange(id, { kind, versionSeq, path, locator });
      return { kind, versionSeq, path, locator };
    }
    const file = this.docs.file(id, versionSeq, path);
    if (kind === "rendered") {
      if (!file.renderedHash && file.mediaType.split(";")[0] !== "text/html") {
        throw new DocError("Target file has no rendered document representation");
      }
      return {
        kind,
        versionSeq,
        path,
        locator: target.locator === null ? null : renderedLocator(target.locator),
      };
    }
    if (target.locator === null) return { kind, versionSeq, path, locator: null };
    const locator = sourceLocator(target.locator);
    await this.sourceRange(id, { kind, versionSeq, path, locator });
    return { kind, versionSeq, path, locator };
  }

  async sourceRange(id: string, target: DocTarget, verifyQuote = true): Promise<DocSourceRange> {
    if ((target.kind !== "source" && target.kind !== "diff") || !target.locator)
      throw new DocError("Thread has no captured source or diff line range");
    const versionSeq = requireSequence(target.versionSeq);
    const version = this.docs.version(id, versionSeq);
    requireRepresentation(version.kind, target.kind);
    const path = requireDocPath(target.path);
    const locator = sourceLocator(target.locator);
    const side = target.kind === "diff" ? target.locator.side : null;
    let lines: string[];
    if (target.kind === "diff") {
      if (side !== "old" && side !== "new")
        throw new DocError("Diff locator requires an explicit old or new side");
      const file = parseUnifiedDiff(this.docs.patch(id, versionSeq)).find(
        (file) => file.path === path || file.oldPath === path,
      );
      if (!file) throw new DocError("Target file is absent from this patch");
      const rows = file.lines.filter((row) => {
        const line = side === "old" ? row.oldLine : row.newLine;
        return line !== null && line >= locator.start && line <= locator.end;
      });
      if (rows.some((row, i) => (side === "old" ? row.oldLine : row.newLine) !== locator.start + i))
        throw new DocError("Target range crosses a gap in the captured patch");
      lines = rows.map((row) => row.text);
    } else {
      const bytes = await this.docs.readFile(id, versionSeq, path);
      let source: string;
      try {
        source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (source.includes("\0")) throw new Error("Binary source");
      } catch {
        throw new DocError("Binary files support whole-file threads only");
      }
      const all = source.replaceAll("\r\n", "\n").split("\n");
      if (source.endsWith("\n")) all.pop();
      lines = all.slice(locator.start - 1, locator.end);
    }
    if (verifyQuote) checkSourceQuote(lines, locator);
    else if (lines.length !== locator.end - locator.start + 1)
      throw new DocError("Target range is absent from captured content");
    return {
      docId: id,
      versionSeq,
      path,
      side,
      start: locator.start,
      end: locator.end,
      text: lines.join("\n"),
    };
  }
}

export interface TargetColumns {
  target_kind: DocTarget["kind"];
  target_version_seq: number | null;
  target_path: string | null;
  locator_json: string | null;
}

export function targetColumns(target: DocTarget): TargetColumns {
  return {
    target_kind: target.kind,
    target_version_seq: "versionSeq" in target ? target.versionSeq : null,
    target_path: "path" in target ? target.path : null,
    locator_json:
      "locator" in target && target.locator !== null ? JSON.stringify(target.locator) : null,
  };
}

export function targetFromColumns(row: TargetColumns): DocTarget {
  const locator = row.locator_json === null ? null : JSON.parse(row.locator_json);
  switch (row.target_kind) {
    case "doc":
      return { kind: "doc" };
    case "doc_summary":
      return { kind: row.target_kind, locator };
    case "version_summary":
      return { kind: row.target_kind, versionSeq: row.target_version_seq!, locator };
    default:
      return {
        kind: row.target_kind,
        versionSeq: row.target_version_seq!,
        path: row.target_path!,
        locator,
      };
  }
}
