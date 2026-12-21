import "./zod-config.ts";
import "./touch-input.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { RegisteredClient } from "../shared/client-access.ts";
import type { Project } from "../shared/contracts.ts";
import type { ProjectIconUpload } from "../shared/project-icon.ts";
import { suggestedProjectSlug } from "../shared/project-slug.ts";
import { Activity } from "./activity.tsx";
import { call, mutation, request } from "./api.ts";
import { ApprovalsView, useApprovals } from "./approvals.tsx";
import { CliLoginApproval } from "./cli-login.tsx";
import { CliPairing } from "./cli-pairing.tsx";
import { ClientGrants } from "./client-grants.tsx";
import { CommandPalette } from "./command-palette.tsx";
import { CopyId } from "./copy-id.tsx";
import { useMediaQuery } from "./doc/mobile/useMediaQuery.ts";
import { fullTime, relativeTime } from "./format.ts";
import { HistoryView, type Repo } from "./history.tsx";
import { LibraryView } from "./library.tsx";
import { connectLive, invalidateLive, useLive } from "./live.ts";
import { Login } from "./login.tsx";
import { MachineConnections } from "./machine-connections.tsx";
import { McpPairing } from "./mcp-pairing.tsx";
import {
  compactLayout,
  initialCollapsed,
  isEditing,
  isScopedView,
  readView,
  Sidebar,
  type View,
  views,
} from "./navigation.tsx";
import { ProjectEditorDialog, ProjectIcon, ProjectIconInput } from "./project-icon.tsx";
import {
  knownProjectIds,
  projectColor,
  reconcileProjectScope,
  scopeFilter,
  scopeName,
} from "./project-scope.ts";
import { entityKey, routeHref, routeParams, updateRoute } from "./route.ts";
import { SessionsView } from "./sessions.tsx";
import { SettingsView } from "./settings.tsx";
import { TasksView } from "./tasks.tsx";
import { TowerEnrollmentView } from "./tower-enrollment.tsx";
import {
  Banner,
  Brand,
  Button,
  Checkbox,
  Dialog,
  ErrorText,
  IconButton,
  LoginFrame,
  useAction,
} from "./ui.tsx";

function NewProject({ close, created }: { close: () => void; created: (p: Project) => void }) {
  const [name, setName] = useState("");
  const [fallback, setFallback] = useState(false);
  const [slug, setSlug] = useState<string | null>(null);
  const [icon, setIcon] = useState<ProjectIconUpload | null>(null);
  const [iconLoading, setIconLoading] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <Dialog title="New project" close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (iconLoading) return;
          void run(async () => {
            const p = await call<Project>("projects_create", {
              name,
              is_fallback: fallback || undefined,
              icon,
              slug: slug ?? suggestedProjectSlug(name),
              ...mutation(),
            });
            created(p);
            close();
          });
        }}
      >
        <label>
          Name
          <input required maxLength={300} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Slug
          <input
            required
            maxLength={16}
            pattern="[A-Z][A-Z0-9]*"
            value={slug ?? suggestedProjectSlug(name)}
            onChange={(e) => setSlug(e.target.value.toUpperCase())}
          />
        </label>
        <p className="muted small">
          Task IDs start at {slug ?? suggestedProjectSlug(name)}-1. The slug cannot change after
          creation.
        </p>
        <Checkbox
          label="Use when no project can be inferred"
          checked={fallback}
          onChange={(e) => setFallback(e.target.checked)}
        />
        <ProjectIconInput
          value={icon}
          change={setIcon}
          pending={setIconLoading}
          disabled={busy || iconLoading}
        />
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || iconLoading}>
            Create project
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
function Connections({ mcp, manageMachines }: { mcp: string; manageMachines: () => void }) {
  const refresh = useLive({ normal: ["access"] });
  const [clients, setClients] = useState<RegisteredClient[]>([]);
  const [editing, setEditing] = useState<RegisteredClient | null>(null);
  const [loadError, setLoadError] = useState("");
  const { busy, error, run } = useAction();
  const load = useCallback(() => request<typeof clients>("/api/clients").then(setClients), []);
  const reload = useCallback(
    () =>
      load().then(
        () => setLoadError(""),
        (e: Error) => setLoadError(e.message),
      ),
    [load],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh the client list when server updates arrive.
  useEffect(() => {
    void reload();
  }, [reload, refresh]);
  const reloadAccess = async () => {
    const next = await request<RegisteredClient[]>("/api/clients");
    setClients(next);
    setEditing((previous) => next.find((c) => c.id === previous?.id) ?? null);
  };
  useEffect(() => {
    const timer = setInterval(() => void reload(), 30000);
    return () => clearInterval(timer);
  }, [reload]);
  const selected = editing;
  return (
    <div className="page connections">
      <header className="page-header">
        <div>
          <h1>Agent connections</h1>
          <p>
            Clients, coding agents, and development machines that can reach this server. Each
            connection has only the access you grant, and you can revoke it at any time.
          </p>
        </div>
      </header>
      <ErrorText>{error || loadError}</ErrorText>
      <section className="page-section" aria-labelledby="clients-title">
        <div className="section-head">
          <div>
            <h2 id="clients-title">Registered clients</h2>
            <p>
              Revocation stops a client's current tokens and future refreshes. Your browser and this
              server's own CLI stay connected.
            </p>
          </div>
        </div>
        {clients.length ? (
          <ul className="list registered-clients">
            {clients.map((client) => (
              <li key={client.id}>
                <div className="list-main">
                  <div className="list-title">
                    <span>{client.name}</span>
                    <span className="label-chip">
                      {client.audience === "mcp" ? "MCP" : "CLI / API"}
                    </span>
                    {!!client.revoked && <span className="status-chip warning">Revoked</span>}
                  </div>
                  <div className="list-meta">
                    <span>
                      {client.last_used_at ? (
                        <>
                          Last used{" "}
                          <time
                            dateTime={client.last_used_at}
                            title={fullTime(client.last_used_at)}
                          >
                            {relativeTime(client.last_used_at)}
                          </time>
                        </>
                      ) : (
                        "No usage recorded"
                      )}
                    </span>
                    <span>Registered {new Date(client.created_at).toLocaleDateString()}</span>
                    <CopyId value={client.id} />
                  </div>
                </div>
                <div className="list-actions">
                  <Button className="compact" onClick={() => setEditing(client)}>
                    Manage access
                  </Button>
                  {!client.revoked && (
                    <Button
                      className="compact"
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        if (confirm(`Revoke ${client.name}'s access?`))
                          void run(async () => {
                            await request(`/api/clients/${client.id}/revoke`, {});
                            await load();
                          });
                      }}
                    >
                      Revoke
                    </Button>
                  )}
                  {!!client.revoked && (
                    <Button
                      className="compact"
                      variant="danger"
                      disabled={busy}
                      onClick={() => {
                        if (
                          confirm(
                            `Delete ${client.name}? It will be hidden from Connections. Its identity and history are kept as a deleted account.`,
                          )
                        )
                          void run(async () => {
                            await request(
                              `/api/clients/${encodeURIComponent(client.id)}/delete`,
                              {},
                            );
                            if (editing?.id === client.id) setEditing(null);
                            await load();
                          });
                      }}
                    >
                      Delete connection
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="list-empty">
            No clients yet. Each pairing below connects one client with the access you choose.
          </p>
        )}
      </section>
      {selected && (
        <ClientGrants client={selected} close={() => setEditing(null)} saved={reloadAccess} />
      )}
      <MachineConnections manage={manageMachines} />
      <section className="page-section" aria-labelledby="add-title">
        <div className="section-head">
          <div>
            <h2 id="add-title">Add a connection</h2>
            <p>
              Session launch and prompts can run coding agents on your machines. Grant those
              controls only when you intend to allow execution.
            </p>
          </div>
        </div>
        <div className="pairing-panels">
          <CliPairing refresh={refresh} changed={() => void load()} />
          <div className="panel mcp-panel">
            <div className="connection-address">
              <label>
                MCP server URL
                <input readOnly value={mcp} />
              </label>
              <Button
                onClick={() =>
                  void run(async () => {
                    await navigator.clipboard.writeText(mcp);
                  })
                }
              >
                Copy URL
              </Button>
            </div>
            <p className="hint">
              Open pairing below, add this URL in your client's MCP settings, then enter the pairing
              code on the page it opens.
            </p>
            {mcp.startsWith("http:") && (
              <Banner>
                This server uses a local address. Configure an HTTPS public URL before connecting a
                hosted agent.
              </Banner>
            )}
            <McpPairing refresh={refresh} changed={() => void load()} />
          </div>
        </div>
      </section>
    </div>
  );
}
function routedScope(active: Project[]) {
  const route = routeParams();
  const before = route.toString();
  const scope = reconcileProjectScope(route, active);
  if (route.toString() !== before) history.replaceState(null, "", routeHref(route, location.hash));
  return scope;
}
function saveScope(ids: string[]) {
  try {
    localStorage.setItem("allgather-project-scope", ids.join(","));
  } catch {}
}
function savedScope() {
  try {
    const saved = localStorage.getItem("allgather-project-scope");
    return saved === null ? null : saved.split(",").filter(Boolean);
  } catch {
    return null;
  }
}
function WorkspaceApp({ mcp }: { mcp: string }) {
  const [catalog, setCatalog] = useState<{ active: Project[]; archived: Project[] } | null>(null),
    [scope, setScope] = useState<string[]>([]),
    [repos, setRepos] = useState<Repo[]>([]),
    [view, setView] = useState<View>(readView(routeParams().get("view"))),
    [collapsed, setCollapsed] = useState(initialCollapsed),
    [palette, setPalette] = useState(false),
    [routeRevision, setRouteRevision] = useState(0),
    [newProject, setNewProject] = useState(false),
    [editingProject, setEditingProject] = useState<Project | null>(null),
    [error, setError] = useState(""),
    [connected, setConnected] = useState(true);
  const projects = catalog?.active ?? [];
  const projectList = useRef<Project[] | null>(null);
  const mobileLibrary = useMediaQuery(compactLayout) && view === "library";
  const drawer = useRef<HTMLDialogElement>(null);
  const openEntities = useRef(new Map<string, string>());
  const navigate = useCallback((next: View, params: Record<string, string> = {}) => {
    drawer.current?.close();
    updateRoute((route) => {
      const leaving = entityKey(readView(route.get("view")));
      if (leaving) openEntities.current.set(leaving, route.get(leaving) ?? "");
      route.set("view", next);
      for (const key of ["action", "task", "session"]) route.delete(key);
      const returning = entityKey(next);
      const reopened = returning && openEntities.current.get(returning);
      if (reopened) route.set(returning, reopened);
      for (const [key, value] of Object.entries(params)) route.set(key, value);
    }, "push");
    setView(next);
    if (Object.keys(params).length) setRouteRevision((value) => value + 1);
    if (matchMedia(compactLayout).matches) setCollapsed(true);
  }, []);
  const choose = useCallback((ids: string[]) => {
    const slug =
      ids.length === 1 ? projectList.current?.find((p) => p.id === ids[0])?.slug : undefined;
    updateRoute((route) => {
      if (slug) {
        route.set("project_slug", slug);
        route.delete("project");
      } else {
        route.set("project", ids.join(","));
        route.delete("project_slug");
      }
      for (const key of ["task", "session", "action"]) route.delete(key);
    }, "push");
    openEntities.current.clear();
    setScope(ids);
    setRouteRevision((r) => r + 1);
    saveScope(ids);
    if (matchMedia(compactLayout).matches) setCollapsed(true);
  }, []);
  const chooseProject = useCallback(
    (id: string) => {
      choose(id ? [id] : []);
      setView("tasks");
      updateRoute((route) => route.set("view", "tasks"));
    },
    [choose],
  );
  useEffect(() => {
    try {
      localStorage.setItem("allgather-sidebar-collapsed", String(collapsed));
    } catch {}
  }, [collapsed]);
  useEffect(() => {
    history.replaceState(null, "", routeHref(routeParams(), location.hash));
    const back = () => {
      drawer.current?.close();
      openEntities.current.clear();
      const p = routeParams();
      if (projectList.current) setScope(routedScope(projectList.current) ?? []);
      setView(readView(p.get("view")));
      setRouteRevision((r) => r + 1);
    };
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
      }
      if (
        e.key === "[" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isEditing(e.target) &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        if (drawer.current) drawer.current.showModal();
        else setCollapsed((c) => !c);
      }
    };
    window.addEventListener("keydown", key);
    window.addEventListener("popstate", back);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("popstate", back);
    };
  }, []);
  const closePalette = useCallback(() => setPalette(false), []);
  const approvals = useApprovals();
  const pendingApprovals = approvals.filter((row) => row.state === "needs_approval");
  const changed = invalidateLive;
  const projectsRevision = useLive({ normal: ["projects"] }),
    repositoriesRevision = useLive({ normal: ["repositories", "projects"] });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events invalidate this snapshot.
  useEffect(() => {
    let live = true;
    void call<Project[]>("projects_list", { state: "all" })
      .then((ps) => {
        if (!live) return;
        const active = ps.filter((p) => !p.archived_at);
        const initial = !projectList.current;
        projectList.current = active;
        setCatalog({ active, archived: ps.filter((p) => p.archived_at) });
        setError("");
        const saved = savedScope();
        const known = saved && knownProjectIds(saved, active);
        if (known && known !== saved) saveScope(known);
        const routed = routedScope(active);
        if (initial) setScope(routed ?? known ?? (active[0] ? [active[0].id] : []));
        else setScope((current) => knownProjectIds(current, active));
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [projectsRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events invalidate this snapshot.
  useEffect(() => {
    let live = true;
    void call<Repo[]>("repositories_list", scopeFilter(scope))
      .then((rs) => {
        if (live) setRepos(rs);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [scope, repositoriesRevision]);
  useEffect(() => connectLive(setConnected), []);
  const sidebar = (
    <Sidebar
      view={view}
      scope={scope}
      projects={projects}
      archivedProjects={catalog?.archived ?? []}
      pending={pendingApprovals.length}
      connected={connected}
      collapsed={!mobileLibrary && collapsed}
      drawer={mobileLibrary}
      navigate={navigate}
      choose={choose}
      newProject={() => setNewProject(true)}
      editProject={setEditingProject}
      search={() => setPalette(true)}
      toggle={() => (mobileLibrary ? drawer.current?.close() : setCollapsed((v) => !v))}
    />
  );
  return (
    <div
      className={`workspace-shell ${mobileLibrary ? "mobile-library" : collapsed ? "sidebar-collapsed" : ""}`}
    >
      {mobileLibrary ? (
        <dialog
          ref={drawer}
          aria-label="Workspace navigation"
          className="library-navigation"
          onKeyDown={(event) => {
            if (event.key === "[" && !event.altKey && !event.metaKey && !event.ctrlKey) {
              event.stopPropagation();
              event.currentTarget.close();
            }
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) event.currentTarget.close();
          }}
        >
          {sidebar}
        </dialog>
      ) : (
        sidebar
      )}
      {!mobileLibrary && !collapsed && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="Close sidebar"
          onClick={() => setCollapsed(true)}
        />
      )}
      <div className="workspace-body">
        <header className="workspace-topbar">
          {mobileLibrary && (
            <IconButton
              icon="menu"
              label="Open navigation"
              aria-haspopup="dialog"
              onClick={() => drawer.current?.showModal()}
            />
          )}
          <div className="topbar-scope">
            {mobileLibrary ? (
              <span className="scope-note">
                {scopeName(projects.filter((p) => scope.includes(p.id)))}
              </span>
            ) : !isScopedView(view) ? (
              <span className="scope-note">Workspace</span>
            ) : scope.length ? (
              projects
                .filter((p) => scope.includes(p.id))
                .map((p) =>
                  scope.length === 1 ? (
                    <span key={p.id} className="scope-single">
                      <Button
                        variant="quiet"
                        className="project-icon-button"
                        aria-label="Edit project"
                        title={`Edit ${p.name}`}
                        onClick={() => setEditingProject(p)}
                      >
                        <ProjectIcon project={p} />
                      </Button>
                      <span className="scope-project-name">{p.name}</span>
                    </span>
                  ) : (
                    <span key={p.id} className="scope-chip">
                      <i style={{ background: projectColor(p) }} />
                      {p.name}
                    </span>
                  ),
                )
            ) : (
              <span className="scope-note">All projects</span>
            )}
          </div>
          <span className="breadcrumb-separator">/</span>
          <span className="workspace-view-title">{views.find(([name]) => name === view)?.[1]}</span>
          <div id="view-heading" />
        </header>
        {pendingApprovals.length > 0 && view !== "approvals" && (
          <Banner strip action={{ label: "Review requests", run: () => navigate("approvals") }}>
            {pendingApprovals.length} agent request{pendingApprovals.length === 1 ? "" : "s"} need
            your approval.
          </Banner>
        )}
        {!connected && (
          <Banner strip>Connection interrupted. The page will refresh after reconnection.</Banner>
        )}
        <main className="app-main" data-view={view}>
          <ErrorText>{error}</ErrorText>
          {!catalog && !error && isScopedView(view) ? (
            <p role="status" className="list-empty">
              Loading projects…
            </p>
          ) : view === "tasks" ? (
            <TasksView
              key={`${scope.join(",")}:${routeRevision}`}
              scope={scope}
              title={
                scope.length ? scopeName(projects.filter((p) => scope.includes(p.id))) : "All tasks"
              }
              repos={repos}
              changed={changed}
              newProject={() => setNewProject(true)}
            />
          ) : view === "library" ? (
            <LibraryView
              key={routeRevision}
              scope={scope}
              projects={projects}
              changed={changed}
              mobile={mobileLibrary}
            />
          ) : view === "sessions" ? (
            <SessionsView key={routeRevision} scope={scope} changed={changed} />
          ) : view === "history" ? (
            <HistoryView scope={scope} projects={projects} repos={repos} changed={changed} />
          ) : view === "approvals" ? (
            <ApprovalsView rows={approvals} changed={changed} />
          ) : view === "settings" ? (
            <SettingsView />
          ) : view === "activity" ? (
            <Activity scope={scope} />
          ) : (
            <Connections
              mcp={mcp}
              manageMachines={() => navigate("sessions", { action: "machines" })}
            />
          )}
        </main>
      </div>
      {palette && (
        <CommandPalette
          scope={scope}
          projects={projects}
          navigate={navigate}
          chooseProject={chooseProject}
          newProject={() => setNewProject(true)}
          editProject={setEditingProject}
          close={closePalette}
        />
      )}
      {editingProject && (
        <ProjectEditorDialog
          project={editingProject}
          close={() => setEditingProject(null)}
          saved={() => {
            setEditingProject(null);
            changed();
          }}
        />
      )}
      {newProject && (
        <NewProject
          close={() => setNewProject(false)}
          created={(p) => {
            chooseProject(p.id);
            changed();
          }}
        />
      )}
    </div>
  );
}
function App() {
  const [session, setSession] = useState<{ authenticated: boolean; mcp_url: string } | null>(null),
    [error, setError] = useState("");
  const load = useCallback(() => {
    void request<NonNullable<typeof session>>("/api/session")
      .then(setSession)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  if (error)
    return (
      <LoginFrame>
        <Brand />
        <ErrorText>{error}</ErrorText>
        <Button onClick={load}>Try again</Button>
      </LoginFrame>
    );
  if (!session)
    return (
      <LoginFrame>
        <Brand />
        <p>Connecting…</p>
      </LoginFrame>
    );
  if (location.pathname === "/welcome") return <Login welcome done={load} />;
  if (!session.authenticated) return <Login done={load} />;
  if (location.pathname.startsWith("/tower/enroll/")) return <TowerEnrollmentView />;
  if (location.pathname.startsWith("/cli/login/")) return <CliLoginApproval />;
  return <WorkspaceApp mcp={session.mcp_url} />;
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
