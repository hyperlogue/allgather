import type { ArtifactUtility } from "../../shared/preview-protocol.ts";

export function createPreviewAssets(
  root: string,
): Pick<ArtifactUtility, "readAsset" | "bindImage" | "bindMedia"> {
  const address = (path: string) =>
    root + String(path).split("/").map(encodeURIComponent).join("/");
  const bound = new WeakMap<Element, () => void>();
  const bind = <T extends HTMLImageElement | HTMLMediaElement>(
    element: T,
    path: string,
    stop: (element: T) => void,
  ) => {
    bound.get(element)?.();
    const src = address(path);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      bound.delete(element);
      if (element.getAttribute("src") !== src) return;
      element.removeAttribute("src");
      stop(element);
    };
    bound.set(element, release);
    element.src = src;
    return release;
  };
  return {
    async readAsset(path) {
      const response = await fetch(address(path));
      if (!response.ok) throw new Error("Asset is not a published file in this version");
      return response.blob();
    },
    bindImage(image, path) {
      bound.get(image)?.();
      if (image.hasAttribute("src") || image.hasAttribute("srcset") || image.closest("picture"))
        throw new Error("Bind a plain img without src or srcset");
      if (image.loading !== "eager" && image.fetchPriority !== "high") image.loading = "lazy";
      return bind(image, path, () => {});
    },
    bindMedia(media, path) {
      bound.get(media)?.();
      if (media.hasAttribute("src")) throw new Error("Bind an audio or video element without src");
      return bind(media, path, (element) => element.load());
    },
  };
}
