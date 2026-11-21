export const HTML_TEMPLATE_REVISION = "allgather-html-template-1";

export interface HtmlTemplate {
  beforeUrl: Uint8Array<ArrayBuffer>;
  afterUrl: Uint8Array<ArrayBuffer>;
}

const localImage = (value: string | null) =>
  value !== null && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(value.trim());

export async function prepareHtmlTemplate(bytes: Uint8Array): Promise<HtmlTemplate> {
  // The marker exists only during preparation. Its offset in the escaped
  // source lets each response splice in its scoped URL without parsing HTML.
  const marker = crypto.randomUUID();
  const map = `<script type="importmap">${JSON.stringify({ imports: { "/r3/utility.js": marker } })}</script>`;
  let injected = false;
  const source = await new HTMLRewriter()
    .on("*", {
      element(element) {
        if (injected || element.tagName === "html") return;
        injected = true;
        element.before(map, { html: true });
      },
    })
    .on("img", {
      element(image) {
        const src = image.getAttribute("src");
        const srcset = image.getAttribute("srcset");
        if (!srcset && !localImage(src)) return;
        // Keep authored candidates from the preload scanner until the preview
        // supplies cached bytes. Attribute entities stay encoded for the parser.
        for (const [name, value] of [
          ["src", src],
          ["srcset", srcset],
        ] as const) {
          if (value === null) continue;
          image.setAttribute(`data-r3-static-${name}`, value);
          image.removeAttribute(name);
        }
      },
    })
    .onDocument({
      end(end) {
        if (!injected) end.append(map, { html: true });
      },
    })
    .transform(new Response(new Uint8Array(bytes)))
    .text();
  const escaped = JSON.stringify(source).replaceAll("<", "\\u003c");
  const start = escaped.indexOf(marker);
  if (start < 0 || escaped.indexOf(marker, start + marker.length) !== -1)
    throw new Error("Invalid import map insertion point");
  const encoder = new TextEncoder();
  return {
    beforeUrl: encoder.encode(escaped.slice(0, start)),
    afterUrl: encoder.encode(escaped.slice(start + marker.length)),
  };
}

// The URL sits in the import map's JSON string, itself inside the shell's JSON string.
export const templateUrl = (url: string) =>
  JSON.stringify(JSON.stringify(url).slice(1, -1)).slice(1, -1).replaceAll("<", "\\u003c");

// Prepared templates depend only on the published bytes, so each HTML blob is
// rewritten once per process and every preview scope splices its own URL.
export class HtmlTemplates {
  private readonly entries = new Map<string, Promise<HtmlTemplate>>();
  private readonly sizes = new Map<string, number>();
  private bytes = 0;
  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  get(hash: string, read: () => Promise<Uint8Array>): Promise<HtmlTemplate> {
    const cached = this.entries.get(hash);
    if (cached) {
      this.entries.delete(hash);
      this.entries.set(hash, cached);
      return cached;
    }
    const pending = read().then(prepareHtmlTemplate);
    this.entries.set(hash, pending);
    pending.then(
      (template) => {
        if (this.entries.get(hash) !== pending) return;
        const size = template.beforeUrl.byteLength + template.afterUrl.byteLength;
        if (size > this.maxBytes / 4) {
          this.entries.delete(hash);
          return;
        }
        this.sizes.set(hash, size);
        this.bytes += size;
        for (const key of this.entries.keys()) {
          if (this.bytes <= this.maxBytes) break;
          const evicted = this.sizes.get(key);
          if (evicted === undefined) continue;
          this.entries.delete(key);
          this.sizes.delete(key);
          this.bytes -= evicted;
        }
      },
      () => {
        if (this.entries.get(hash) === pending) this.entries.delete(hash);
      },
    );
    return pending;
  }
}
