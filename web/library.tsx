import { type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import type { Page, Project } from "../shared/contracts.ts";
import type { Doc } from "../shared/docs.ts";
import { docViewerPath, type TagBranch } from "../shared/library.ts";
import { call } from "./api.ts";
import { ContextDialog, ContextLink } from "./context.tsx";
import { useDocumentTitle } from "./document-title.ts";
import { fullTime, relativeTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { useLive } from "./live.ts";
import { scopeFilter, singleProject } from "./project-scope.ts";
import { docHref, routeParams, updateRoute } from "./route.ts";
import {
  Button,
  Chip,
  Dialog,
  EmptyState,
  ErrorText,
  IconButton,
  PageHeading,
  Segmented,
  useAction,
  usePopover,
} from "./ui.tsx";

function NewPage({
  project,
  branch,
  close,
  opened,
}: {
  project: string;
  branch: string;
  close: () => void;
  opened: (id: string) => void;
}) {
  const [title, setTitle] = useState(""),
    key = useRef(crypto.randomUUID()),
    { busy, error, run } = useAction();
  return (
    <Dialog title="New Page" close={close}>
      <form
        className="library-create"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const doc = await call<Doc>("docs_create", {
              kind: "page",
              project_id: project || undefined,
              tags: branch ? [branch] : [],
              title,
              operation_key: key.current,
            });
            opened(doc.id);
            close();
          });
        }}
      >
        <label>
          Title
          <input required autoFocus value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <ErrorText>{error}</ErrorText>
        <Button type="submit" variant="primary" disabled={busy}>
          Create Page
        </Button>
      </form>
    </Dialog>
  );
}
const docStates: readonly (readonly [string, string])[] = [
  ["active", "Active"],
  ["trashed", "Trash"],
];
function canPrepareViewer() {
  const { connection } = navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  };
  return !connection?.saveData && !connection?.effectiveType?.endsWith("2g");
}

export function LibraryView({
  scope,
  projects,
  changed,
  mobile,
}: {
  scope: string[];
  projects: Project[];
  changed: () => void;
  mobile: boolean;
}) {
  const refresh = useLive({ normal: ["docs"] });
  const project = singleProject(scope);
  const readme = projects.find((p) => p.id === project)?.readme_doc_id;
  const listScroll = useRef(0);
  const listContainer = useRef<HTMLElement | null>(null);
  const attachList = useCallback((node: HTMLElement | null) => {
    const container = node?.closest<HTMLElement>(".app-main") ?? null;
    listContainer.current = container;
    if (container && listScroll.current) {
      container.scrollTop = listScroll.current;
      listScroll.current = 0;
    }
  }, []);
  const filtersDialog = useRef<HTMLDialogElement>(null);
  const prefixHistory = useRef<"push" | "replace">("push");
  const [page, setPage] = useState<Page<Doc>>({ items: [], total: 0, next_cursor: null }),
    [state, setState] = useState("active"),
    [branch, setBranch] = useState(() => routeParams().get("tag") ?? ""),
    [untagged, setUntagged] = useState(() => routeParams().has("untagged")),
    [prefix, setPrefix] = useState(() => routeParams().get("tag_prefix") ?? ""),
    [branches, setBranches] = useState<TagBranch[]>([]),
    [query, setQuery] = useState(""),
    [selected, setSelected] = useState(() => routeParams().get("doc") ?? ""),
    [frameTitle, setFrameTitle] = useState<{ id: string; title: string | null } | null>(null),
    [create, setCreate] = useState(false),
    [context, setContext] = useState(false),
    [cursor, setCursor] = useState(0),
    [error, setError] = useState(""),
    frame = useRef<HTMLIFrameElement>(null);
  const tagPrefix = prefix.trim();
  const tagControl = useRef<HTMLFieldSetElement>(null);
  const [tagsOpen, setTagsOpen] = useState(false);
  usePopover(tagsOpen && !mobile && !selected, setTagsOpen, tagControl, {
    items: ".library-tags button, .library-tags input",
    initial: ".library-tags input",
    trigger: ".library-tag-trigger",
  });
  function closeTags() {
    setTagsOpen(false);
    tagControl.current?.querySelector<HTMLButtonElement>(".library-tag-trigger")?.focus();
  }
  const [viewer, setViewer] = useState({ key: 0, target: "" });
  const resetViewer = useCallback(() => {
    setViewer(({ key }) => ({ key: key + 1, target: "" }));
  }, []);
  function showPage(offset = 0) {
    setCursor(offset);
    listContainer.current?.scrollTo(0, 0);
  }
  function navigateTags(next: string, unassigned = false, startsWith?: string) {
    if (!mobile && startsWith === undefined) closeTags();
    if (branch !== next) {
      setBranches([]);
      filtersDialog.current?.querySelector(".dialog-body")?.scrollTo(0, 0);
    }
    setBranch(next);
    setUntagged(unassigned);
    setPrefix(startsWith ?? "");
    showPage();
    const mode = startsWith === undefined ? "push" : prefixHistory.current;
    updateRoute((route) => {
      for (const [key, value] of [
        ["tag", next],
        ["untagged", unassigned ? "1" : ""],
        ["tag_prefix", startsWith?.trim() ?? ""],
      ]) {
        if (value) route.set(key, value);
        else route.delete(key);
      }
    }, mode);
  }
  useEffect(() => {
    const pop = () => {
      const q = routeParams();
      setBranch(q.get("tag") ?? "");
      setUntagged(q.has("untagged"));
      setPrefix(q.get("tag_prefix") ?? "");
      resetViewer();
      setSelected(q.get("doc") ?? "");
      setCursor(0);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [resetViewer]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload counts after document changes.
  useEffect(() => {
    if (selected) return;
    let live = true;
    void call<TagBranch[]>("docs_tags", { ...scopeFilter(scope), branch: branch || undefined })
      .then((data) => {
        if (live) setBranches(data);
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope, branch, refresh, selected]);
  const back = useCallback(() => {
    resetViewer();
    setSelected("");
    setContext(false);
    updateRoute((route) => {
      route.delete("doc");
      route.delete("version");
    });
  }, [resetViewer]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh counters reload committed server state.
  useEffect(() => {
    if (selected) return;
    let live = true;
    const filters = { tag: branch || undefined, untagged, tag_prefix: tagPrefix || undefined };
    const request = query
      ? call<{ docs: Doc[]; total: number; nextOffset: number | null }>("docs_search", {
          query,
          ...filters,
          ...scopeFilter(scope),
          state,
          cursor,
        }).then((r) => ({ items: r.docs, total: r.total, next_cursor: r.nextOffset }))
      : call<Page<Doc>>("docs_list", { ...scopeFilter(scope), ...filters, state, cursor });
    void request
      .then((p) => {
        if (live) {
          setPage(p);
          setError("");
        }
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope, state, query, cursor, refresh, branch, untagged, tagPrefix, selected]);
  useEffect(() => {
    const listener = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== frame.current?.contentWindow) return;
      if (e.data?.type === "allgather-doc-open" && typeof e.data.id === "string") {
        const { id, version } = e.data;
        updateRoute((route) => {
          route.set("view", "library");
          route.set("doc", id);
          route.delete("version");
          if (typeof version === "string") route.set("version", version);
        });
        resetViewer();
        setSelected(e.data.id);
      } else if (e.data?.id === selected) {
        if (
          e.data.type === "allgather-doc-title" &&
          (typeof e.data.title === "string" || e.data.title === null)
        ) {
          setFrameTitle({ id: selected, title: e.data.title });
        } else if (e.data.type === "allgather-doc-deleted") {
          back();
          changed();
        } else if (e.data.type === "allgather-doc-library") back();
        else if (e.data.type === "allgather-doc-context") setContext(true);
      }
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [back, changed, selected, resetViewer]);
  useDocumentTitle(selected && frameTitle?.id === selected ? frameTitle.title : null);
  const opened = (id: string) => {
    listScroll.current = listContainer.current?.scrollTop ?? 0;
    if (frame.current?.hasAttribute("data-viewer-ready"))
      setViewer((current) => ({ ...current, target: id }));
    setSelected(id);
    updateRoute((route) => {
      route.set("view", "library");
      route.set("doc", id);
      route.delete("version");
    }, "push");
  };
  const openLink = (id: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    opened(id);
  };
  const opening = page.items.find((doc) => doc.id === selected);
  const prepared = selected
    ? viewer.target === selected
    : page.items.length > 0 && canPrepareViewer();
  const version = routeParams().get("version");
  const workspace = (
    <div hidden={!selected} className={selected ? "doc-workspace" : undefined}>
      {(selected || prepared) && (
        <iframe
          key={prepared ? viewer.key : selected}
          ref={frame}
          title="Document workspace"
          data-doc-id={selected || undefined}
          data-doc-kind={opening?.kind}
          data-doc-version={opening?.latestVersion?.seq}
          src={
            prepared
              ? docViewerPath
              : docHref(selected) + (version ? `?version=${encodeURIComponent(version)}` : "")
          }
          className={selected ? "doc-frame" : undefined}
        />
      )}
      {selected && context && <ContextDialog id={selected} close={() => setContext(false)} />}
    </div>
  );
  if (selected) return workspace;
  const applied = [
    state === "trashed" && "Trash",
    untagged ? "Untagged" : branch,
    !untagged && tagPrefix && `Starts with “${tagPrefix}”`,
  ].filter(Boolean);
  const stateFilter = (
    <Segmented
      label="Document state"
      options={docStates}
      value={state}
      change={(value) => {
        setState(value);
        showPage();
      }}
    />
  );
  const tagLabel = untagged
    ? "Untagged"
    : [branch, tagPrefix && `Starts with “${tagPrefix}”`].filter(Boolean).join(" · ");
  const normalizedPrefix = tagPrefix.normalize("NFC").toLowerCase();
  const visibleTags = branches.filter(({ name }) => {
    const path = name.normalize("NFC").toLowerCase();
    return path.startsWith(normalizedPrefix) || normalizedPrefix.startsWith(`${path}/`);
  });
  const tagFilters = (
    <nav className="library-tags" aria-label="Browse by tag">
      <Button aria-pressed={!tagLabel} onClick={() => navigateTags("")}>
        All documents
      </Button>
      <Button aria-pressed={untagged} onClick={() => navigateTags("", true)}>
        Untagged
      </Button>
      {branch && (
        <div className="library-tag-path">
          {branch
            .split("/")
            .filter(Boolean)
            .map((part, i, parts) => {
              const path = parts.slice(0, i + 1).join("/");
              return (
                <Button
                  key={path}
                  aria-current={path === branch ? "location" : undefined}
                  onClick={() => navigateTags(path)}
                >
                  {part}
                </Button>
              );
            })}
        </div>
      )}
      {(!mobile || !untagged) && (
        <>
          <label>
            <span className={mobile ? undefined : "sr-only"}>Tag starts with</span>
            <input
              type="search"
              placeholder={
                mobile ? undefined : branch ? "Full tag starts with…" : "Tag starts with…"
              }
              value={prefix}
              onKeyDown={(event) => {
                if (!mobile && event.key === "Enter" && !event.nativeEvent.isComposing) closeTags();
              }}
              maxLength={256}
              onFocus={() => {
                prefixHistory.current = "push";
              }}
              onChange={(e) => {
                navigateTags(branch, false, e.target.value);
                prefixHistory.current = "replace";
              }}
            />
          </label>
          {visibleTags.map((b) => (
            <Button className="library-tag" key={b.name} onClick={() => navigateTags(b.name)}>
              {b.name.split("/").at(-1)}
              {state === "active" && <span>{mobile ? ` (${b.count})` : b.count}</span>}
            </Button>
          ))}
        </>
      )}
    </nav>
  );
  return (
    <>
      {workspace}
      <PageHeading>
        <div>
          <h1>Library</h1>
          <p>Pages, published docs, and their discussions.</p>
        </div>
        {project && <ContextLink id={project} label="Project links" compact={mobile} />}
        <Button variant="primary" onClick={() => setCreate(true)}>
          {mobile && <Icon name="plus" />}
          New Page
        </Button>
      </PageHeading>
      <div className="task-toolbar library-toolbar">
        {!mobile && stateFilter}
        {readme && (
          <a className="button-link" href={docHref(readme)} onClick={openLink(readme)}>
            README
          </a>
        )}
        {!mobile && (
          <fieldset
            aria-label="Filter by tag"
            className="library-tag-control"
            ref={tagControl}
            onBlur={(event) => {
              if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
                setTagsOpen(false);
            }}
          >
            <Button
              className="library-tag-trigger"
              aria-expanded={tagsOpen}
              title={tagLabel || "Filter by tag"}
              onClick={() => setTagsOpen(!tagsOpen)}
            >
              <Icon name="tag" />
              <span>{tagLabel || "Tags"}</span>
              <Icon name="chevron" />
            </Button>
            {tagLabel && (
              <IconButton icon="close" label="Clear tag filter" onClick={() => navigateTags("")} />
            )}
            {tagsOpen && tagFilters}
          </fieldset>
        )}
        <label className="search">
          <span className="sr-only">Search library</span>
          <Icon name="search" />
          <input
            type="search"
            placeholder="Search library"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              showPage();
            }}
          />
        </label>
        {mobile && (
          <Button
            className="library-filter-trigger"
            aria-label="Library filters"
            aria-describedby={applied.length > 0 ? "library-applied-filters" : undefined}
            aria-haspopup="dialog"
            onClick={() => filtersDialog.current?.showModal()}
          >
            <Icon name="settings" />
            {applied.length > 0 && <span className="filter-count">{applied.length}</span>}
          </Button>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      {mobile && (
        <>
          {applied.length > 0 && (
            <div className="library-filter-summary">
              <span id="library-applied-filters">{applied.join(" · ")}</span>
              <Button
                variant="quiet"
                aria-label="Clear filters"
                onClick={() => {
                  setState("active");
                  if (branch || prefix || untagged) navigateTags("");
                  else showPage();
                }}
              >
                Clear
              </Button>
            </div>
          )}
          <dialog
            className="library-filters"
            ref={filtersDialog}
            aria-label="Library filters"
            onKeyDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              if (event.target === event.currentTarget) event.currentTarget.close();
            }}
          >
            <div className="dialog-head">
              <h2>Library filters</h2>
              <Button variant="primary" onClick={() => filtersDialog.current?.close()}>
                Done
              </Button>
            </div>
            <div className="dialog-body">
              {stateFilter}
              {tagFilters}
            </div>
          </dialog>
        </>
      )}
      <section ref={mobile ? attachList : undefined} className="doc-list" aria-label="Documents">
        {page.items.map((a) => (
          <a href={docHref(a.id)} className="doc-row" key={a.id} onClick={openLink(a.id)}>
            <span className={`doc-kind ${a.kind}`} aria-hidden="true">
              <Icon name={a.kind === "page" ? "edit" : a.kind} />
            </span>
            <span className="doc-row-main">
              <strong>{a.title ?? a.id}</strong>
              <small>
                {mobile && a.tags?.length ? (
                  <span className="doc-row-tags">{a.tags.join(" · ")}</span>
                ) : (
                  a.tags?.map((t) => <span key={t}>{t}</span>)
                )}
                {a.purgeAfter && (
                  <span className="doc-row-purge">
                    Eligible for permanent deletion {fullTime(a.purgeAfter)}
                  </span>
                )}
                <span className="doc-row-type">
                  {
                    {
                      page: "Page",
                      html: mobile ? "HTML" : "HTML doc",
                      files: "Files",
                      diff: "Diff",
                    }[a.kind]
                  }
                </span>
                <span className="doc-row-version">
                  {a.latestVersion ? (
                    <>
                      {mobile ? "v" : "Version "}
                      {a.latestVersion.seq}
                      {a.latestVersion.label && ` · ${a.latestVersion.label}`}
                    </>
                  ) : !mobile ? (
                    "No saved version"
                  ) : a.kind === "page" ? (
                    "No snapshot"
                  ) : (
                    "No version"
                  )}
                </span>
              </small>
            </span>
            {a.unhandledCount ? (
              mobile ? (
                <span className="doc-row-replies">
                  <Icon name="replies" />
                  {a.unhandledCount}
                  <span className="sr-only">
                    {a.unhandledCount === 1 ? " reply" : " replies"} to review
                  </span>
                </span>
              ) : (
                <Chip tone="action">
                  {a.unhandledCount} {a.unhandledCount === 1 ? "reply" : "replies"} to review
                </Chip>
              )
            ) : null}
            <time dateTime={a.updatedAt} title={fullTime(a.updatedAt)}>
              {relativeTime(a.updatedAt)}
            </time>
          </a>
        ))}
        {!page.items.length && (
          <EmptyState
            title={query || applied.length ? "No matching documents" : "No documents here yet"}
          >
            {applied.length
              ? "Clear filters to see more documents."
              : query
                ? "Try different words, or search documents in Trash."
                : "Create a Page or publish a doc from an agent."}
          </EmptyState>
        )}
        {(cursor > 0 || page.next_cursor !== null) && (
          <div className="pagination">
            <span className="muted small">{page.total} documents</span>
            <span className="pagination-buttons">
              <Button disabled={!cursor} onClick={() => showPage(Math.max(0, cursor - 50))}>
                Previous
              </Button>
              <Button
                disabled={page.next_cursor === null}
                onClick={() => showPage(page.next_cursor ?? 0)}
              >
                Next
              </Button>
            </span>
          </div>
        )}
      </section>
      {create && (
        <NewPage
          project={project}
          branch={branch}
          close={() => setCreate(false)}
          opened={(id) => {
            opened(id);
            changed();
          }}
        />
      )}
    </>
  );
}
