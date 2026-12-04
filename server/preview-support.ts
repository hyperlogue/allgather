import { normalizeRenderedText } from "../shared/rendered-text.ts";
import { createPreviewAssets } from "../web/artifact/preview-assets.ts";
import { previewIceComplete } from "../web/artifact/preview-capture.ts";
import { connectPreview } from "../web/artifact/preview-channel.ts";
import { installPreviewLayout } from "../web/artifact/preview-layout.ts";
import { installMarkdownTheme } from "../web/artifact/preview-markdown.ts";
import { createPreviewMedia } from "../web/artifact/preview-media.ts";
import { installPreviewNavigation } from "../web/artifact/preview-navigation.ts";
import { installPreviewRuntime } from "../web/artifact/preview-runtime.ts";
import { installPreviewScroll } from "../web/artifact/preview-scroll.ts";
import { createArtifactUtility } from "../web/artifact/preview-utility.ts";
import { restoreReadingPosition } from "../web/artifact/restore-reading-position.ts";
import { composerKeyAction, observeTextSelection } from "../web/artifact/selection-events.ts";
import type { PreviewScope } from "./preview-contexts.ts";
import type { PreviewSupport } from "./preview-host.ts";

function parameters(scope: PreviewScope): string {
  return JSON.stringify({
    applicationOrigin: scope.applicationOrigin,
    artifactId: scope.artifactId,
    versionSeq: scope.versionSeq,
    entryPath: scope.entryPath,
    resourceRoot: `${scope.origin}/v/${scope.versionSeq}/`,
    presentation: scope.presentation,
    capture: scope.network === "external",
  });
}

export const previewSupport: PreviewSupport = {
  config: parameters,
  runtime: () =>
    `(() => { const script = document.currentScript;
const config = {...JSON.parse(script.getAttribute("data-r3")), contextId: window.name};
const markdown = script.hasAttribute("data-r3-markdown");
const connection = (${connectPreview.toString()})(config);
(${installPreviewScroll.toString()})(config, connection, ${restoreReadingPosition.toString()});
(${installMarkdownTheme.toString()})(config, connection, markdown);
(${installPreviewLayout.toString()})(config, connection, markdown || config.presentation === "media");
(${installPreviewNavigation.toString()})(config, connection);
const getUserMedia = (${createPreviewMedia.toString()})(config, connection, ${previewIceComplete.toString()});
const utility = (${createArtifactUtility.toString()})(config, connection, (${createPreviewAssets.toString()})(config.resourceRoot), getUserMedia);
Object.defineProperty(globalThis, "__r3ArtifactUtility", {value: utility});
(${installPreviewRuntime.toString()})(config, ${normalizeRenderedText.toString()}, connection, ${observeTextSelection.toString()}, ${composerKeyAction.toString()}); })();`,
  utility: () =>
    "const allgather = globalThis.__r3ArtifactUtility; export { allgather, allgather as r3 }; export default allgather;",
};
