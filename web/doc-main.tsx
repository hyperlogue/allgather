import "./theme.ts";
import "./touch-input.ts";
import "@blocknote/core/style.css";
import "@blocknote/react/style.css";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DocApiError } from "../shared/doc-client.ts";
import { api, loadDoc } from "./doc/api.ts";
import { DocPreview } from "./doc/components/DocPreview.tsx";
import { DocTags } from "./doc/components/DocTags.tsx";
import { WorkspaceHeader } from "./doc/components/WorkspaceHeader.tsx";
import { docApi } from "./doc/doc-api.ts";
import { DocPage } from "./doc/doc-page.tsx";
import { refreshDoc } from "./doc/doc-refresh.ts";
import { Button, StrokeIcon } from "./doc/ui.tsx";
import { prefetchDocFiles } from "./doc/useDocContent.ts";
import { documentTitle, useDocumentTitle } from "./document-title.ts";
import { connectLive, live } from "./live.ts";
import { useDarkTheme } from "./theme.ts";

const data = { ...docApi, themeStyle: api.themeStyle };
function Workspace() {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  useDarkTheme();
  const id = decodeURIComponent(location.pathname.split("/").at(-1) ?? "");
  useEffect(() => {
    const frame = window.frameElement;
    if (!frame) return;
    const kind = frame.getAttribute("data-doc-kind");
    if (kind === "page") void import("./library-page.tsx").catch(() => {});
    else
      void prefetchDocFiles(
        queryClient,
        data,
        id,
        kind,
        Number(frame.getAttribute("data-doc-version")),
        location.search,
      );
  }, [queryClient, id]);
  const {
    data: detail,
    error: detailError,
    refetch,
  } = useQuery(
    {
      queryKey: ["doc", id],
      queryFn: ({ signal, queryKey }) => loadDoc(id, signal, !queryClient.getQueryData(queryKey)),
    },
    queryClient,
  );
  const auth = detailError instanceof DocApiError && detailError.status === 401;
  const unavailable = detailError instanceof DocApiError && detailError.status < 500;
  const ready = !!detail && !unavailable;
  const error = detailError?.message;
  const embedded = parent !== window;
  const libraryAction = (action: "library" | "publish" | "context") =>
    parent.postMessage({ type: `allgather-doc-${action}`, id }, location.origin);
  useEffect(() => {
    if (!ready) return;
    const stop = live.subscribe({ fast: [`doc:${id}`], normal: ["docs", "tasks"] }, () => {
      void queryClient.invalidateQueries({ queryKey: ["doc-watchers", id] });
      void refreshDoc(queryClient, id);
    });
    const disconnect = connectLive();
    return () => {
      stop();
      disconnect();
    };
  }, [ready, id, queryClient]);
  const title = ready ? documentTitle(detail.title) : null;
  useDocumentTitle(title);
  useEffect(() => {
    if (embedded) parent.postMessage({ type: "allgather-doc-title", id, title }, location.origin);
  }, [embedded, id, title]);
  if (!ready)
    return (
      <>
        <WorkspaceHeader
          embedded={embedded}
          onHome={embedded ? () => libraryAction("library") : undefined}
        />
        <p className="doc-boot" role={error ? "alert" : "status"}>
          {auth ? (
            <>
              <a href="/" target="_top">
                Sign in to AllGather
              </a>{" "}
              to open this doc.
            </>
          ) : (
            error || "Opening doc…"
          )}
        </p>
      </>
    );
  return (
    <DocPage
      detail={detail}
      data={data}
      actions={docApi}
      renderPreview={(props) => <DocPreview {...props} />}
      persistLocation
      queryClient={queryClient}
      chrome={{
        header: (children) => (
          <WorkspaceHeader
            embedded={embedded}
            onHome={embedded ? () => libraryAction("library") : undefined}
            tools={
              error && (
                <Button
                  variant="ghost"
                  className="max-md:size-9 max-md:justify-center max-md:p-0 max-md:text-warning-700 dark:max-md:text-warning-300"
                  onClick={() => void refetch()}
                  title={error}
                >
                  <StrokeIcon className="size-4 md:hidden">
                    <path d="M20 4v6h-6M20 10a8 8 0 1 0-1 7" />
                  </StrokeIcon>
                  <span className="max-md:sr-only">Retry refresh</span>
                </Button>
              )
            }
          >
            {children}
          </WorkspaceHeader>
        ),
        separateViewHref: embedded ? location.href : undefined,
        actions: (close) => (
          <>
            <DocTags doc={detail} updated={() => refreshDoc(queryClient, id)} />
            {embedded && (
              <>
                <Button
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    close();
                    libraryAction("context");
                  }}
                >
                  View context
                </Button>
              </>
            )}
          </>
        ),
        onOpenDoc: (target, href) => {
          if (parent !== window)
            parent.postMessage(
              {
                type: "allgather-doc-open",
                id: target,
                version: new URL(href, location.origin).searchParams.get("version"),
              },
              location.origin,
            );
          else location.assign(href);
        },
        onDeleted: () => {
          if (parent !== window)
            parent.postMessage({ type: "allgather-doc-deleted", id }, location.origin);
          else location.assign("/?view=library");
        },
      }}
    />
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Workspace />);
