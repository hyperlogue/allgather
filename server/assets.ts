import { watch } from "node:fs";
import type { HTMLBundle } from "bun";
import { acceptsGzip, gzipBody } from "./compress.ts";

interface Asset {
  body: Blob;
  type: string;
  gzip?: Blob;
}
const fingerprint = /-[a-z0-9]{8}\.(?:js|css|woff2|svg|png)$/;
const builds = new WeakMap<HTMLBundle, ReturnType<typeof buildAssets>>();
export async function buildBrowser(index: string) {
  const built = await Bun.build({
    entrypoints: [index],
    target: "browser",
    splitting: index.endsWith("doc.html"),
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: index.endsWith("doc.html") ? [(await import("bun-plugin-tailwind")).default] : [],
  });
  if (!built.success) throw new AggregateError(built.logs, "Browser build failed");
  return built;
}
function assetPath(file: { path: string; publicPath?: string }) {
  return file.publicPath ?? `/${file.path.split("/").at(-1)}`;
}
async function buildAssets(bundle: HTMLBundle) {
  const assets = new Map<string, Asset>();
  let index: Asset | undefined;
  if (bundle.files) {
    for (const file of bundle.files) {
      const asset = { body: Bun.file(file.path), type: file.headers["content-type"] };
      if (file.loader === "html" && file.isEntry) index = asset;
      else assets.set(assetPath(file), asset);
    }
  } else {
    const built = await buildBrowser(bundle.index);
    for (const output of built.outputs) {
      const asset = { body: new Blob([await output.arrayBuffer()]), type: output.type };
      if (output.path.endsWith(".html")) index = asset;
      else assets.set(assetPath(output), asset);
    }
  }
  if (!index) throw new Error("Browser entrypoint is missing");
  let html = await index.body.text();
  for (const path of assets.keys()) {
    const filename = path.slice(1);
    for (const quote of ['"', "'"]) {
      html = html.replaceAll(`${quote}./${filename}${quote}`, `${quote}${path}${quote}`);
      html = html.replaceAll(`${quote}${filename}${quote}`, `${quote}${path}${quote}`);
    }
  }
  await Promise.all(
    [...assets].map(async ([path, asset]) => {
      if (!/\.(js|css)$/.test(path) || asset.body.size < 1024) return;
      asset.gzip = new Blob([await gzipBody(await asset.body.bytes())]);
    }),
  );
  index = { ...index, body: new Blob([html]) };
  const hints = [...assets.keys()]
    .filter((path) => /^\/chunk-[a-z0-9]{8}\.(js|css)$/.test(path) && html.includes(path))
    .map((path) => `<meta name="doc-asset" content="${path}">`)
    .join("");
  return { assets, index, hints, html };
}
function buildFailure(error: unknown) {
  const logs = error instanceof AggregateError ? error.errors.map(String) : [];
  return new Response([String(error), ...logs].join("\n"), {
    status: 500,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
function currentBuild(bundle: HTMLBundle) {
  let pending = builds.get(bundle);
  if (!pending) {
    const started = buildAssets(bundle);
    builds.set(bundle, started);
    started.catch(() => {
      if (builds.get(bundle) === started) builds.delete(bundle);
    });
    pending = started;
  }
  return pending;
}
export function watchAssets(directory: string, bundles: HTMLBundle[]) {
  const watcher = watch(directory, { recursive: true }, () => {
    for (const bundle of bundles) builds.delete(bundle);
  });
  return () => watcher.close();
}
export async function loadAssets(
  bundle: HTMLBundle,
  documentRoute: (path: string) => boolean = (path) =>
    ["/", "/sign-in", "/welcome"].includes(path) ||
    /^\/[tsp]\/[^/]+$/.test(path) ||
    /^\/tower\/enroll\/enrollment-[a-zA-Z0-9]+$/.test(path) ||
    /^\/cli\/login\/cli-login-[A-Za-z0-9_-]{43}$/.test(path),
  viewer?: HTMLBundle,
) {
  await currentBuild(bundle);
  return async (request: Request) => {
    let built: Awaited<ReturnType<typeof buildAssets>>;
    try {
      built = await currentBuild(bundle);
    } catch (error) {
      return buildFailure(error);
    }
    const path = new URL(request.url).pathname;
    const asset =
      built.assets.get(path) ??
      built.assets.get(`/${path.split("/").at(-1)}`) ??
      (documentRoute(path) ? built.index : undefined);
    if (!asset || !["GET", "HEAD"].includes(request.method))
      return new Response("Not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    const headers = new Headers({
      "content-type": asset.type,
      "cache-control":
        asset !== built.index && fingerprint.test(path)
          ? "private, max-age=31536000, immutable"
          : "no-cache",
    });
    let body = asset.body;
    if (asset === built.index && viewer) {
      const hints = await currentBuild(viewer).then(
        (build) => build.hints,
        () => "",
      );
      if (hints) body = new Blob([built.html.replace("</head>", `${hints}</head>`)]);
    }
    if (asset.gzip) {
      headers.set("vary", "Accept-Encoding");
      if (acceptsGzip(request)) {
        headers.set("content-encoding", "gzip");
        body = asset.gzip;
      }
    }
    return new Response(request.method === "HEAD" ? null : body, { headers });
  };
}
