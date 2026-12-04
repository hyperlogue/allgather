export const HTML_TEMPLATE_REVISION = "allgather-html-template-3";

export interface HtmlTemplate {
  before: Uint8Array<ArrayBuffer>;
  after: Uint8Array<ArrayBuffer>;
}

// Published HTML is served as authored. The only addition is the review
// runtime, placed where it runs before any publisher script.
export async function prepareHtmlTemplate(
  bytes: Uint8Array,
  placement: "first" | "last" = "first",
): Promise<HtmlTemplate> {
  const marker = `<!--${crypto.randomUUID()}-->`;
  let injected = false;
  const rewriter = new HTMLRewriter();
  if (placement === "last")
    rewriter.on("body", {
      element(body) {
        if (injected) return;
        injected = true;
        body.append(marker, { html: true });
      },
    });
  else
    rewriter.on("*", {
      element(element) {
        if (injected || element.tagName === "html") return;
        injected = true;
        if (element.tagName === "head") element.prepend(marker, { html: true });
        else element.before(marker, { html: true });
      },
    });
  const source = await rewriter
    .onDocument({
      end(end) {
        if (!injected) end.append(marker, { html: true });
      },
    })
    .transform(new Response(new Uint8Array(bytes)))
    .text();
  const start = source.indexOf(marker);
  if (start < 0 || source.indexOf(marker, start + marker.length) !== -1)
    throw new Error("Invalid runtime insertion point");
  const encoder = new TextEncoder();
  return {
    before: encoder.encode(source.slice(0, start)),
    after: encoder.encode(source.slice(start + marker.length)),
  };
}

// Prepared templates depend only on the published bytes, so each document is
// rewritten once per process and every response splices its own runtime.
export class HtmlTemplates {
  private readonly entries = new Map<string, Promise<HtmlTemplate>>();
  private readonly sizes = new Map<string, number>();
  private bytes = 0;
  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  get(
    key: string,
    read: () => Promise<Uint8Array>,
    placement: "first" | "last" = "first",
  ): Promise<HtmlTemplate> {
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const pending = read().then((bytes) => prepareHtmlTemplate(bytes, placement));
    this.entries.set(key, pending);
    pending.then(
      (template) => {
        if (this.entries.get(key) !== pending) return;
        const size = template.before.byteLength + template.after.byteLength;
        if (size > this.maxBytes / 4) {
          this.entries.delete(key);
          return;
        }
        this.sizes.set(key, size);
        this.bytes += size;
        for (const entry of this.entries.keys()) {
          if (this.bytes <= this.maxBytes) break;
          const evicted = this.sizes.get(entry);
          if (evicted === undefined) continue;
          this.entries.delete(entry);
          this.sizes.delete(entry);
          this.bytes -= evicted;
        }
      },
      () => {
        if (this.entries.get(key) === pending) this.entries.delete(key);
      },
    );
    return pending;
  }
}
