import type { Context } from "hono";
import { ArtifactError } from "../shared/artifact-validation.ts";
import { resourceResponse } from "./artifact-resources.ts";
import type { ArtifactStore } from "./artifact-store.ts";

export const artifactBlobPath = (hash: string) => `/api/artifact-blobs/${hash}`;

export function artifactBlobResponse(
  c: Context,
  store: ArtifactStore,
  scope: () => { sql: string; args: (string | number)[] },
): Promise<Response> {
  const hash = c.req.param("hash") ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new ArtifactError("Invalid content digest");
  return resourceResponse(c.req.raw, () => store.publishedBlob(hash, scope()), {
    filename: hash,
  });
}

export function deferStaticSources(rewriter: HTMLRewriter): HTMLRewriter {
  const relative = (value: string | null) =>
    !!value?.trim() && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(value.trim());
  const defer = (element: HTMLRewriterTypes.Element, names: string[]) => {
    for (const name of names) {
      const value = element.getAttribute(name);
      if (value === null) continue;
      element.setAttribute(`data-r3-static-${name}`, value);
      element.removeAttribute(name);
    }
  };
  return rewriter
    .on("img", {
      element(image) {
        if (image.getAttribute("srcset") || relative(image.getAttribute("src")))
          defer(image, ["src", "srcset"]);
      },
    })
    .on("video, audio", {
      element(media) {
        for (const name of ["src", "poster"])
          if (relative(media.getAttribute(name))) defer(media, [name]);
      },
    })
    .on("video > source, audio > source", {
      element(source) {
        if (relative(source.getAttribute("src"))) defer(source, ["src"]);
      },
    });
}
