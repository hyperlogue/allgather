import { normalizeRenderedText } from "../shared/rendered-text.ts";
import { createPreviewAssets } from "../web/artifact/preview-assets.ts";
import { previewIceComplete } from "../web/artifact/preview-capture.ts";
import { connectPreview } from "../web/artifact/preview-channel.ts";
import { installPreviewLayout } from "../web/artifact/preview-layout.ts";
import { installMarkdownTheme } from "../web/artifact/preview-markdown.ts";
import { installMarkdownDocument } from "../web/artifact/preview-markdown-document.ts";
import { createPreviewMedia } from "../web/artifact/preview-media.ts";
import { installPreviewNavigation } from "../web/artifact/preview-navigation.ts";
import { installPreviewRuntime } from "../web/artifact/preview-runtime.ts";
import { installPreviewScroll } from "../web/artifact/preview-scroll.ts";
import { installStaticImages } from "../web/artifact/preview-static-images.ts";
import {
  bootstrapPreviewDocument,
  installPreviewStorage,
} from "../web/artifact/preview-storage.ts";
import { createArtifactUtility } from "../web/artifact/preview-utility.ts";
import { restoreReadingPosition } from "../web/artifact/restore-reading-position.ts";
import { composerKeyAction, observeTextSelection } from "../web/artifact/selection-events.ts";
import { type PreviewScope, previewRoot } from "./preview-contexts.ts";
import type { PreviewSupport } from "./preview-host.ts";

function parameters(scope: PreviewScope): string {
  return JSON.stringify({
    contextId: scope.id,
    applicationOrigin: scope.applicationOrigin,
    artifactId: scope.artifactId,
    versionSeq: scope.versionSeq,
    entryPath: scope.entryPath,
    resourceRoot: `${previewRoot(scope)}/files/`,
    presentation: scope.presentation,
    capture: scope.network === "external",
  }).replaceAll("<", "\\u003c");
}

export const previewSupport: PreviewSupport = {
  runtime: (scope) =>
    `(() => { const config = ${parameters(scope)};
const markdown = document.currentScript?.hasAttribute("data-r3-markdown") === true;
const shell = document.currentScript?.hasAttribute("data-r3-markdown-shell") === true;
const htmlShell = document.currentScript?.hasAttribute("data-r3-html-shell") === true;
const start = () => {
const connection = (${connectPreview.toString()})(config);
const install = () => {
(${installPreviewScroll.toString()})(config, connection, ${restoreReadingPosition.toString()});
(${installMarkdownTheme.toString()})(config, connection, markdown);
(${installPreviewLayout.toString()})(config, connection, markdown || config.presentation === "media");
(${installPreviewNavigation.toString()})(config, connection);
const getUserMedia = (${createPreviewMedia.toString()})(config, connection, ${previewIceComplete.toString()});
const utility = (${createArtifactUtility.toString()})(config, connection, (${createPreviewAssets.toString()}), getUserMedia);
Object.defineProperty(globalThis, "__r3ArtifactUtility", {value: utility});
if (htmlShell) (${installStaticImages.toString()})(config.resourceRoot, utility.readAsset);
(${installPreviewRuntime.toString()})(config, ${normalizeRenderedText.toString()}, connection, ${observeTextSelection.toString()}, ${composerKeyAction.toString()}); };
if (shell) (${installMarkdownDocument.toString()})(config, connection, install); else install(); };
if (htmlShell) (${bootstrapPreviewDocument.toString()})(config, start, ${installPreviewStorage.toString()}); else start(); })();`,
  utility: () => "const r3 = globalThis.__r3ArtifactUtility; export { r3 }; export default r3;",
};
