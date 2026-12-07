import { useCallback, useEffect, useRef, useState } from "react";
import type { Artifact, ArtifactDetail, ArtifactVersion } from "../shared/artifacts.ts";
import type { Page } from "../shared/contracts.ts";
import type { TagBranch } from "../shared/library.ts";
import { call } from "./api.ts";
import { ContextDialog } from "./context.tsx";
import { fullTime, relativeTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { ReviewForm } from "./library-review.tsx";
import { scopeFilter, singleProject } from "./project-scope.ts";
import {
  Button,
  Chip,
  Dialog,
  EmptyState,
  ErrorText,
  FileInput,
  PageHeading,
  Segmented,
  Select,
  useAction,
} from "./ui.tsx";

async function encode(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let data = "";
  for (let at = 0; at < bytes.length; at += 8192)
    data += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(data);
}
function Publication({
  project,
  artifact,
  close,
  published,
}: {
  project: string;
  artifact?: Artifact;
  close: () => void;
  published: (id: string) => void;
}) {
  const [kind, setKind] = useState(artifact?.kind ?? "html"),
    [title, setTitle] = useState(""),
    [files, setFiles] = useState<File[]>([]),
    [patch, setPatch] = useState(""),
    [label, setLabel] = useState(""),
    [summary, setSummary] = useState(""),
    [task, setTask] = useState(""),
    [created, setCreated] = useState<Artifact | undefined>(artifact),
    { busy, error, run } = useAction(),
    keys = useRef({ create: crypto.randomUUID(), publish: crypto.randomUUID() });
  return (
    <Dialog title={created ? "Publish a version" : "New artifact"} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            let content: Record<string, unknown>;
            if (kind === "diff") content = { kind, patch };
            else {
              if (!files.length) throw new Error("Choose files to publish");
              if (
                files.length > 10000 ||
                files.reduce((sum, f) => sum + f.size, 0) > 128 * 1024 * 1024 ||
                files.some((f) => f.size > 64 * 1024 * 1024)
              )
                throw new Error(
                  "A capture supports up to 10,000 files, 64 MiB per file, and 128 MiB in total",
                );
              content = {
                kind,
                files: await Promise.all(
                  files.map(async (f) => ({
                    path: f.webkitRelativePath
                      ? f.webkitRelativePath.split("/").slice(1).join("/")
                      : f.name,
                    mediaType: f.name.endsWith(".html")
                      ? "text/html"
                      : f.name.endsWith(".md")
                        ? "text/markdown"
                        : f.type || "application/octet-stream",
                    base64: await encode(f),
                  })),
                ),
              };
            }
            let record = created;
            if (!record) {
              record = await call<Artifact>("docs_create", {
                kind,
                title: title || undefined,
                project_id: project || undefined,
                task_id: task || undefined,
                operation_key: keys.current.create,
              });
              setCreated(record);
            }
            await call<ArtifactVersion>("docs_publish", {
              artifact_id: record.id,
              expected_seq: record.latestVersion?.seq ?? 0,
              content,
              label: label || undefined,
              summary: summary || undefined,
              task_id: task || undefined,
              operation_key: keys.current.publish,
            });
            published(record.id);
            close();
          });
        }}
      >
        {!created && (
          <>
            <label>
              Title
              <input value={title} onChange={(e) => setTitle(e.target.value)} required />
            </label>
            <label>
              Kind
              <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="html">HTML page</option>
                <option value="files">Files and documents</option>
                <option value="diff">Git diff</option>
              </Select>
            </label>
          </>
        )}
        {kind === "diff" ? (
          <label>
            Unified diff
            <textarea rows={10} required value={patch} onChange={(e) => setPatch(e.target.value)} />
          </label>
        ) : (
          <>
            <div className="file-pair">
              <FileInput
                label="Files"
                multiple
                onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
              />
              <FileInput
                label="Or a folder"
                hint="uploads every file inside"
                {...{ webkitdirectory: "" }}
                multiple
                onChange={(e) => setFiles(Array.from(e.target.files ?? []))}
              />
            </div>
            <p className="muted small">
              {files.length
                ? `${files.length} files selected.`
                : kind === "html"
                  ? "Include index.html and every asset the page needs."
                  : "Publish a complete file set for this version."}
            </p>
          </>
        )}
        <div className="form-row">
          <label>
            Version label
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            Related task ID
            <input value={task} onChange={(e) => setTask(e.target.value)} />
          </label>
        </div>
        <label>
          What changed
          <textarea rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Publishing…" : "Publish"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
function TagEditor({ doc, update }: { doc: Artifact; update: (doc: Artifact) => void }) {
  const [tag, setTag] = useState("");
  const { busy, error, run } = useAction();
  const assign = (name: string, assigned: boolean) =>
    run(async () => {
      update(
        await call<Artifact>("docs_tag", {
          artifact_id: doc.id,
          tag: name,
          assigned,
          operation_key: crypto.randomUUID(),
        }),
      );
      if (assigned) setTag("");
    });
  return (
    <details className="document-tags">
      <summary>Tags{doc.tags?.length ? ` (${doc.tags.length})` : ""}</summary>
      {(doc.tags ?? []).map((t) => (
        <span key={t} className="chip">
          {t}
          {doc.state === "active" && (
            <button
              type="button"
              aria-label={`Remove ${t}`}
              disabled={busy}
              onClick={() => void assign(t, false)}
            >
              ×
            </button>
          )}
        </span>
      ))}
      {doc.state === "active" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void assign(tag, true);
          }}
        >
          <label>
            New tag{" "}
            <input
              maxLength={256}
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              placeholder="plan/202203"
              required
            />
          </label>
          <Button type="submit" disabled={busy}>
            Add tag
          </Button>
        </form>
      )}
      <ErrorText>{error}</ErrorText>
    </details>
  );
}
const artifactStates: readonly (readonly [string, string])[] = [
  ["active", "Active"],
  ["trashed", "Trash"],
];
export function LibraryView({
  scope,
  refresh,
  changed,
}: {
  scope: string[];
  refresh: number;
  changed: () => void;
}) {
  const project = singleProject(scope);
  const [page, setPage] = useState<Page<Artifact>>({ items: [], total: 0, next_cursor: null }),
    [state, setState] = useState("active"),
    [branch, setBranch] = useState(() => new URLSearchParams(location.search).get("tag") ?? ""),
    [untagged, setUntagged] = useState(() => new URLSearchParams(location.search).has("untagged")),
    [prefix, setPrefix] = useState(
      () => new URLSearchParams(location.search).get("tag_prefix") ?? "",
    ),
    [branches, setBranches] = useState<TagBranch[]>([]),
    [query, setQuery] = useState(""),
    [selected, setSelected] = useState(() => new URLSearchParams(location.search).get("doc") ?? ""),
    [detail, setDetail] = useState<ArtifactDetail | null>(null),
    [review, setReview] = useState(false),
    [create, setCreate] = useState(false),
    [publish, setPublish] = useState(false),
    [context, setContext] = useState(false),
    [cursor, setCursor] = useState(0),
    [error, setError] = useState(""),
    frame = useRef<HTMLIFrameElement>(null);
  function navigateTags(next: string, unassigned = false, startsWith = prefix) {
    setBranch(next);
    setUntagged(unassigned);
    setPrefix(startsWith);
    setCursor(0);
    const url = new URL(location.href);
    for (const [key, value] of [
      ["tag", next],
      ["untagged", unassigned ? "1" : ""],
      ["tag_prefix", startsWith],
    ]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    history.pushState(null, "", url);
  }
  useEffect(() => {
    const pop = () => {
      const q = new URLSearchParams(location.search);
      setBranch(q.get("tag") ?? "");
      setUntagged(q.has("untagged"));
      setPrefix(q.get("tag_prefix") ?? "");
      setSelected(q.get("doc") ?? "");
      setCursor(0);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload counts after document changes.
  useEffect(() => {
    let live = true;
    void call<TagBranch[]>("docs_tags", { ...scopeFilter(scope), branch: branch || undefined })
      .then((data) => {
        if (live) setBranches(data);
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope, branch, refresh]);
  const back = useCallback(() => {
    setReview(false);
    setSelected("");
    setPublish(false);
    setContext(false);
    const url = new URL(location.href);
    url.searchParams.delete("doc");
    url.searchParams.delete("version");
    history.replaceState(null, "", url);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh counters reload committed server state.
  useEffect(() => {
    let live = true;
    const filters = { tag: branch || undefined, untagged, tag_prefix: prefix || undefined };
    const request = query
      ? call<{ artifacts: Artifact[]; total: number; nextOffset: number | null }>("docs_search", {
          query,
          ...filters,
          ...scopeFilter(scope),
          state,
          cursor,
        }).then((r) => ({ items: r.artifacts, total: r.total, next_cursor: r.nextOffset }))
      : call<Page<Artifact>>("docs_list", { ...scopeFilter(scope), ...filters, state, cursor });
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
  }, [scope, state, query, cursor, refresh, branch, untagged, prefix]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh counters reload committed server state.
  useEffect(() => {
    let live = true;
    if (selected)
      void call<ArtifactDetail>("docs_get", { artifact_id: selected })
        .then((a) => live && setDetail(a))
        .catch((e) => live && setError(e.message));
    else setDetail(null);
    return () => {
      live = false;
    };
  }, [selected, refresh]);
  useEffect(() => {
    const listener = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== frame.current?.contentWindow) return;
      if (e.data?.type === "allgather-artifact-open" && typeof e.data.id === "string") {
        const url = new URL(location.href);
        url.searchParams.set("view", "library");
        url.searchParams.set("doc", e.data.id);
        url.searchParams.delete("version");
        if (typeof e.data.version === "string") url.searchParams.set("version", e.data.version);
        history.replaceState(null, "", url);
        setSelected(e.data.id);
        changed();
      } else if (e.data?.id === selected) {
        if (e.data.type === "allgather-artifact-deleted") {
          back();
          changed();
        } else if (e.data.type === "allgather-artifact-library") back();
        else if (e.data.type === "allgather-artifact-context") setContext(true);
        else if (
          e.data.type === "allgather-artifact-publish" &&
          detail?.id === selected &&
          detail.state === "active"
        )
          setPublish(true);
      }
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [back, changed, detail, selected]);
  const opened = (id: string) => {
    setSelected(id);
    const url = new URL(location.href);
    url.searchParams.set("view", "library");
    url.searchParams.set("doc", id);
    history.replaceState(null, "", url);
    changed();
  };
  if (selected)
    return (
      <div className="artifact-workspace">
        <ErrorText>{error}</ErrorText>
        {detail?.id === selected && (
          <TagEditor
            doc={detail}
            update={(d) => {
              setDetail((current) => current && { ...current, ...d });
              changed();
            }}
          />
        )}
        {detail?.id === selected && detail.state === "active" && !!detail.latestVersion && (
          <Button onClick={() => setReview(true)}>Request review</Button>
        )}
        {review && detail && (
          <ReviewForm
            doc={detail}
            initial={Number(new URLSearchParams(location.search).get("version")) || undefined}
            close={() => setReview(false)}
          />
        )}
        <iframe
          ref={frame}
          title="Artifact workspace"
          src={`/doc/${encodeURIComponent(selected)}${new URLSearchParams(location.search).has("version") ? `?version=${encodeURIComponent(new URLSearchParams(location.search).get("version") ?? "")}` : ""}`}
          className="artifact-frame"
        />
        {context && <ContextDialog id={selected} close={() => setContext(false)} />}
        {publish && detail && (
          <Publication
            project={project}
            artifact={detail}
            close={() => setPublish(false)}
            published={opened}
          />
        )}
      </div>
    );
  return (
    <>
      <PageHeading>
        <div>
          <h1>Library</h1>
          <p>Published results and the discussion that moves work forward.</p>
        </div>
        <Button variant="primary" onClick={() => setCreate(true)}>
          New artifact
        </Button>
      </PageHeading>
      <div className="task-toolbar library-toolbar">
        <Segmented
          label="Artifact state"
          options={artifactStates}
          value={state}
          change={(v) => {
            setState(v);
            setCursor(0);
          }}
        />
        <label className="search">
          <span className="sr-only">Search library</span>
          <Icon name="search" />
          <input
            type="search"
            placeholder="Search content and comments"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
          />
        </label>
      </div>
      <ErrorText>{error}</ErrorText>
      <nav className="library-tags" aria-label="Browse by tag">
        <Button onClick={() => navigateTags("", false, "")}>All documents</Button>
        {branch
          .split("/")
          .filter(Boolean)
          .map((part, i, parts) => (
            <Button
              key={parts.slice(0, i + 1).join("/")}
              onClick={() => navigateTags(parts.slice(0, i + 1).join("/"), false, "")}
            >
              {part}
            </Button>
          ))}
        <Button aria-pressed={untagged} onClick={() => navigateTags("", true, "")}>
          Untagged
        </Button>
        {!untagged && (
          <>
            <label>
              Tag starts with{" "}
              <input
                type="search"
                value={prefix}
                onChange={(e) => navigateTags(branch, false, e.target.value)}
              />
            </label>
            {branches.map((b) => (
              <Button key={b.name} onClick={() => navigateTags(b.name, false, "")}>
                {b.name.split("/").at(-1)} ({b.count})
              </Button>
            ))}
          </>
        )}
      </nav>
      <section className="artifact-list" aria-label="Artifacts">
        {page.items.map((a) => (
          <button type="button" className="artifact-row" key={a.id} onClick={() => opened(a.id)}>
            <span className={`artifact-kind ${a.kind}`} aria-hidden="true">
              <Icon name={a.kind} />
            </span>
            <span className="artifact-row-main">
              <strong>{a.title ?? a.id}</strong>
              <small>
                {a.tags?.map((t) => (
                  <span key={t}>{t}</span>
                ))}
                {a.purgeAfter && (
                  <span>Eligible for permanent deletion {fullTime(a.purgeAfter)}</span>
                )}
                <span>{a.kind === "html" ? "Page" : a.kind === "files" ? "Files" : "Diff"}</span>
                <span>
                  {a.latestVersion
                    ? `Version ${a.latestVersion.seq}${a.latestVersion.label ? ` · ${a.latestVersion.label}` : ""}`
                    : "No publication yet"}
                </span>
              </small>
            </span>
            {a.unhandledCount ? (
              <Chip tone="action">{a.unhandledCount} replies to review</Chip>
            ) : null}
            <time dateTime={a.updatedAt} title={fullTime(a.updatedAt)}>
              {relativeTime(a.updatedAt)}
            </time>
          </button>
        ))}
        {!page.items.length && (
          <EmptyState title={query ? "No matching artifacts" : "No artifacts here yet"}>
            {query
              ? "Try different words, or search trashed artifacts."
              : "Publish a page, document, or diff from the browser or the CLI."}
          </EmptyState>
        )}
        {(cursor > 0 || page.next_cursor !== null) && (
          <div className="pagination">
            <span className="muted small">{page.total} artifacts</span>
            <span className="pagination-buttons">
              <Button disabled={!cursor} onClick={() => setCursor(Math.max(0, cursor - 50))}>
                Previous
              </Button>
              <Button
                disabled={page.next_cursor === null}
                onClick={() => setCursor(page.next_cursor ?? 0)}
              >
                Next
              </Button>
            </span>
          </div>
        )}
      </section>
      {create && (
        <Publication project={project} close={() => setCreate(false)} published={opened} />
      )}
    </>
  );
}
