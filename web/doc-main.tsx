import "./theme.ts";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, loadBoot } from "./doc/api.ts";
import { DocPreview } from "./doc/components/DocPreview.tsx";
import { WorkspaceHeader } from "./doc/components/WorkspaceHeader.tsx";
import { docApi } from "./doc/doc-api.ts";
import { DocPage } from "./doc/doc-page.tsx";
import { Button } from "./doc/ui.tsx";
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
  const boot = useQuery(
    { queryKey: ["boot"], queryFn: loadBoot, staleTime: Infinity },
    queryClient,
  );
  const auth = boot.data?.needsAuth;
  const { data: detail, error: detailError } = useQuery(
    {
      queryKey: ["doc", id],
      queryFn: ({ signal }) => docApi.detail(id, signal),
      enabled: auth === false,
    },
    queryClient,
  );
  const error = (boot.error ?? detailError)?.message;
  const embedded = parent !== window;
  const libraryAction = (action: "library" | "publish" | "context") =>
    parent.postMessage({ type: `allgather-doc-${action}`, id }, location.origin);
  useEffect(() => {
    if (auth !== false) return;
    const stop = live.subscribe({ fast: [`doc:${id}`], normal: ["docs"] }, () => {
      void queryClient.invalidateQueries({ queryKey: ["doc-watchers", id] });
      void queryClient.invalidateQueries({ queryKey: ["doc", id] });
    });
    const disconnect = connectLive();
    return () => {
      stop();
      disconnect();
    };
  }, [auth, id, queryClient]);
  useDocumentTitle(detail ? documentTitle(detail.title) : null);
  if (auth || error || !detail)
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
          <>
            <WorkspaceHeader
              embedded={embedded}
              onHome={embedded ? () => libraryAction("library") : undefined}
            >
              {children}
            </WorkspaceHeader>
            {detail.delivery && (
              <details className="doc-delivery">
                <summary>
                  {detail.delivery.event === "trashed"
                    ? "Trash notification"
                    : "Last review notification"}{" "}
                  ·{" "}
                  {detail.delivery.acknowledgement === "adapter"
                    ? "Adapter accepted"
                    : (detail.delivery.acknowledgement ?? detail.delivery.state)}
                </summary>
                <p>{detail.delivery.message}</p>
              </details>
            )}
          </>
        ),
        actions: embedded
          ? (close) => (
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
                <a
                  href={location.href}
                  target="_blank"
                  rel="noreferrer"
                  onClick={close}
                  className="flex min-h-8 items-center rounded-md px-2 py-1 text-xs hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-primary-500 dark:hover:bg-neutral-800"
                >
                  Open separately
                </a>
              </>
            )
          : undefined,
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
