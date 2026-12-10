import { join } from "node:path";
import tailwind from "bun-plugin-tailwind";
// Lower Tailwind/nesting in a separate browser pass before the Bun executable build.
export async function docCssPlugin(): Promise<Bun.BunPlugin> {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../web/doc/main.css")],
    target: "browser",
    plugins: [tailwind],
    minify: true,
  });
  if (!build.success || !build.outputs[0])
    throw new AggregateError(build.logs, "Doc stylesheet build failed");
  const css = await build.outputs[0].text();
  return {
    name: "doc-css",
    setup(builder) {
      builder.onLoad({ filter: /web[\\/]doc[\\/]main\.css$/ }, () => ({
        contents: css,
        loader: "css",
      }));
    },
  };
}
