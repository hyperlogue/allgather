import { join } from "node:path";
import { buildBrowser } from "../server/assets.ts";

export async function docAssetsPlugin(): Promise<Bun.BunPlugin> {
  const { outputs } = await buildBrowser(join(import.meta.dir, "../web/doc.html"));
  const assets = new Map(outputs.map((output) => [output.path, output]));
  const imports = outputs.map(
    (output, i) => `import asset${i} from ${JSON.stringify(`doc-asset:${output.path}`)};`,
  );
  const files = outputs.map((output, i) => {
    const metadata = {
      publicPath: `/${output.path.split("/").at(-1)}`,
      loader: output.path.split(".").at(-1),
      isEntry: output.kind === "entry-point",
      headers: { "content-type": output.type },
    };
    return `{path:asset${i},...${JSON.stringify(metadata)}}`;
  });
  return {
    name: "doc-assets",
    setup(builder) {
      builder.onResolve({ filter: /web[\\/]doc\.html$/ }, () => ({
        namespace: "doc-bundle",
        path: "viewer.js",
      }));
      builder.onLoad({ namespace: "doc-bundle", filter: /.*/ }, () => ({
        loader: "js",
        contents: `${imports.join("\n")}\nexport default {index:"doc.html",files:[${files.join(",")}]};`,
      }));
      builder.onResolve({ filter: /^doc-asset:/ }, ({ path }) => ({
        namespace: "doc-assets",
        path: path.slice("doc-asset:".length),
      }));
      builder.onLoad({ namespace: "doc-assets", filter: /.*/ }, async ({ path }) => {
        const asset = assets.get(path);
        if (!asset) throw new Error(`Missing viewer asset ${path}`);
        return { loader: "file", contents: new Uint8Array(await asset.arrayBuffer()) };
      });
    },
  };
}
