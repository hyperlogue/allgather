import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { AgentSession, Page, Project } from "../shared/contracts.ts";
import { call } from "./api.ts";
import logoUrl from "./brand/logo-small.svg";
import { Icon, type IconName } from "./icons.tsx";
import { useLive } from "./live.ts";
import { ProjectIcon } from "./project-icon.tsx";
import { projectColor, scopeFilter, scopeName, scopeRail } from "./project-scope.ts";
import { Button, IconButton, usePopover } from "./ui.tsx";

export const compactLayout = "(max-width: 760px)";
export const scopedViews = [
  ["tasks", "Tasks"],
  ["sessions", "Sessions"],
  ["library", "Library"],
  ["history", "Git history"],
  ["activity", "Activity"],
] as const;
export const workspaceViews = [
  ["approvals", "Approvals"],
  ["connections", "Connections"],
  ["settings", "Settings"],
] as const;
export const views = [...scopedViews, ...workspaceViews] as const;
export type View = (typeof views)[number][0];
export function readView(value: string | null): View {
  return views.find(([view]) => view === value)?.[0] ?? "tasks";
}
export function isScopedView(view: View) {
  return scopedViews.some(([name]) => name === view);
}
export function isEditing(target: EventTarget | null) {
  return (
    target instanceof Element &&
    !!target.closest("input, textarea, select, [contenteditable=true], [role=textbox]")
  );
}
export function initialCollapsed() {
  if (matchMedia(compactLayout).matches) return true;
  try {
    return localStorage.getItem("allgather-sidebar-collapsed") === "true";
  } catch {
    return false;
  }
}
function ProjectMarks({ selected, collapsed }: { selected: Project[]; collapsed: boolean }) {
  if (!selected.length)
    return (
      <span className="scope-marks">
        <img className="scope-mark" src={logoUrl} alt="" />
      </span>
    );
  if (selected.length === 1)
    return (
      <span className="scope-marks">
        {selected[0].icon ? (
          <ProjectIcon project={selected[0]} />
        ) : (
          <span className="scope-mark" style={{ background: projectColor(selected[0]) }}>
            {selected[0].slug.slice(0, 2)}
          </span>
        )}
      </span>
    );
  if (collapsed)
    return (
      <span className="scope-marks">
        <span className="scope-mark" style={{ background: scopeRail(selected) ?? undefined }}>
          {selected.length}
        </span>
      </span>
    );
  return (
    <span className="scope-marks stacked">
      {selected.slice(0, 3).map((p, i) => (
        <span
          key={p.id}
          className="scope-mark"
          style={{ background: projectColor(p), left: i * 3, top: i * 3 }}
        />
      ))}
    </span>
  );
}
function ArchivedProjects({
  projects,
  manage,
}: {
  projects: Project[];
  manage: (project: Project) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <button
        type="button"
        className="scope-option scope-archive"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name="chevron" />
        <span>Archived projects</span>
        <small>{projects.length}</small>
      </button>
      {expanded && (
        <ul className="scope-list" aria-label="Archived projects">
          {projects.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="scope-option"
                aria-haspopup="dialog"
                aria-label={`Manage archived project ${p.name}`}
                onClick={() => manage(p)}
              >
                <ProjectIcon project={p} />
                <span>{p.name}</span>
                <small>{p.slug}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
function ProjectSwitcher({
  scope,
  projects,
  archivedProjects,
  collapsed,
  choose,
  newProject,
  editProject,
}: {
  scope: string[];
  projects: Project[];
  archivedProjects: Project[];
  collapsed: boolean;
  choose: (ids: string[]) => void;
  newProject: () => void;
  editProject: (project: Project) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = projects.filter((p) => scope.includes(p.id));
  const name = scopeName(selected);
  const detail = !selected.length
    ? `${projects.length} project${projects.length === 1 ? "" : "s"}`
    : selected.length === 1
      ? selected[0].slug
      : selected.map((p) => p.name).join(", ");
  usePopover(open, setOpen, root, {
    items: ".scope-popover button, .scope-check",
    initial: '.scope-option[aria-current="true"]',
    trigger: ".scope-switch",
  });
  const pick = (ids: string[]) => {
    choose(ids);
    setOpen(false);
    root.current?.closest("dialog")?.close();
  };
  const manage = (project: Project) => {
    setOpen(false);
    root.current?.querySelector<HTMLButtonElement>(".scope-switch")?.focus();
    editProject(project);
  };
  return (
    <div className="scope-switcher" ref={root}>
      <button
        type="button"
        className="scope-switch"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Project filter: ${name}`}
        title={collapsed ? `Project filter: ${name}` : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <ProjectMarks selected={selected} collapsed={collapsed} />
        <span className="scope-name sidebar-label">
          <b>{name}</b>
          <small>{detail}</small>
        </span>
        <span className="scope-chevron sidebar-label">
          <Icon name="updown" />
        </span>
      </button>
      {open && (
        <div className="scope-popover" role="dialog" aria-label="Project filter">
          <button
            type="button"
            className="scope-option"
            aria-current={!scope.length}
            onClick={() => pick([])}
          >
            <img className="scope-swatch" src={logoUrl} alt="" />
            <span>All projects</span>
            <small>{projects.length}</small>
          </button>
          <hr />
          <ul className="scope-list" aria-label="Projects">
            {projects.map((p) => {
              const included = scope.includes(p.id);
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    className="scope-option"
                    aria-current={included && scope.length === 1}
                    title={`View only ${p.name}`}
                    onClick={() => pick([p.id])}
                  >
                    <span className="scope-swatch" style={{ background: projectColor(p) }} />
                    <span>{p.name}</span>
                    <small>{p.slug}</small>
                  </button>
                  <IconButton
                    icon="edit"
                    className="scope-edit"
                    label={`Edit ${p.name}`}
                    onClick={() => manage(p)}
                  />
                  <input
                    type="checkbox"
                    className="scope-check"
                    checked={included}
                    aria-label={`Include ${p.name}`}
                    title={
                      included ? `Remove ${p.name} from the filter` : `Add ${p.name} to the filter`
                    }
                    onChange={() =>
                      choose(included ? scope.filter((id) => id !== p.id) : [...scope, p.id])
                    }
                  />
                </li>
              );
            })}
          </ul>
          <hr />
          {archivedProjects.length > 0 && (
            <ArchivedProjects projects={archivedProjects} manage={manage} />
          )}
          <button
            type="button"
            className="scope-option"
            aria-label="New project"
            onClick={() => {
              setOpen(false);
              newProject();
            }}
          >
            <Icon name="plus" />
            <span>New project…</span>
          </button>
        </div>
      )}
    </div>
  );
}
function useRecentSessions(scope: string[]) {
  const refresh = useLive({ slow: ["sessions"] });
  const [state, setState] = useState<{ rows: AgentSession[]; error: boolean }>({
    rows: [],
    error: false,
  });
  const key = scope.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events and scope changes reload the snapshot.
  useEffect(() => {
    let active = true;
    void call<Page<AgentSession>>("sessions_search", {
      limit: 5,
      include_runtime: true,
      ...scopeFilter(scope),
    })
      .then((page) => {
        if (active) setState({ rows: page.items, error: false });
      })
      .catch(() => {
        if (active) setState({ rows: [], error: true });
      });
    return () => {
      active = false;
    };
  }, [key, refresh]);
  return state;
}
export function Sidebar({
  view,
  scope,
  projects,
  archivedProjects,
  pending,
  connected,
  drawer,
  collapsed,
  navigate,
  choose,
  newProject,
  editProject,
  search,
  toggle,
}: {
  view: View;
  scope: string[];
  projects: Project[];
  archivedProjects: Project[];
  pending: number;
  connected: boolean;
  drawer: boolean;
  collapsed: boolean;
  navigate: (view: View, params?: Record<string, string>) => void;
  choose: (ids: string[]) => void;
  newProject: () => void;
  editProject: (project: Project) => void;
  search: () => void;
  toggle: () => void;
}) {
  const sessions = useRecentSessions(scope);
  const selected = projects.filter((p) => scope.includes(p.id));
  const rail = scopeRail(selected);
  const viewButton = ([name, label]: readonly [View, string]) => (
    <Button
      key={name}
      aria-label={label}
      title={collapsed ? label : undefined}
      aria-current={view === name ? "page" : undefined}
      onClick={() => navigate(name)}
    >
      <Icon name={name as IconName} />
      <span className="sidebar-label">{label}</span>
      {name === "approvals" && pending > 0 && (
        <span className="nav-count" data-count={pending} aria-hidden="true" />
      )}
    </Button>
  );
  return (
    <aside className="app-header" aria-label="Workspace sidebar">
      <div className="sidebar-top">
        <ProjectSwitcher
          scope={scope}
          projects={projects}
          archivedProjects={archivedProjects}
          collapsed={collapsed}
          choose={choose}
          newProject={newProject}
          editProject={editProject}
        />
        <IconButton
          icon="search"
          className="sidebar-search"
          label="Search or jump"
          title="Search or jump (Ctrl/⌘ K)"
          onClick={search}
        />
        {drawer && <IconButton icon="close" label="Close navigation" onClick={toggle} />}
      </div>
      <div className="sidebar-scroll">
        <div
          className={`sidebar-scope ${rail ? "railed" : ""}`}
          style={rail ? ({ "--scope-rail": rail } as CSSProperties) : undefined}
        >
          {!!selected.length && (
            <div className="sidebar-section-title scope-title">
              <span className="scope-dots" aria-hidden="true">
                {selected.slice(0, 4).map((p) => (
                  <i key={p.id} style={{ background: projectColor(p) }} />
                ))}
              </span>
              <span className="sidebar-label">In {scopeName(selected)}</span>
            </div>
          )}
          <nav aria-label="Filtered by project">{scopedViews.map(viewButton)}</nav>
          <div className="sidebar-section-title">
            <span className="sidebar-label">Recent sessions</span>
          </div>
          <nav aria-label="Recent sessions">
            {sessions.rows.map(({ runtime, ...session }) => (
              <Button
                key={session.id}
                title={`${session.label ?? session.id} · ${runtime?.state ?? "Recorded"}`}
                onClick={() => navigate("sessions", { session: session.id })}
              >
                <span className="agent-avatar">{session.agent_type.slice(0, 2).toUpperCase()}</span>
                <span className="sidebar-label">{session.label ?? session.id}</span>
                {runtime && (
                  <span
                    className={`presence ${runtime.connected && !runtime.fenced ? runtime.state : "offline"}`}
                    role="img"
                    aria-label={runtime.connected ? runtime.state : "Offline"}
                  />
                )}
              </Button>
            ))}
          </nav>
          {!sessions.rows.length && (
            <p className="sidebar-empty sidebar-label">
              {sessions.error
                ? "Sessions unavailable"
                : selected.length
                  ? `No sessions in ${scopeName(selected)} yet`
                  : "No sessions yet"}
            </p>
          )}
        </div>
        <div className="sidebar-section-title">
          <span className="sidebar-label">Workspace</span>
          <span className="sidebar-label section-hint">all projects</span>
        </div>
        <nav aria-label="Workspace">{workspaceViews.map(viewButton)}</nav>
      </div>
      <div className="sidebar-status">
        <span
          className="connection-status"
          role="status"
          title={connected ? "Server connected" : "Reconnecting to server"}
        >
          <span className={`presence ${connected ? "running" : "offline"}`} />
          <span className="sidebar-label connection-label">
            {connected ? "Connected" : "Reconnecting"}
          </span>
        </span>
        {!drawer && (
          <IconButton
            icon="panel"
            className="sidebar-fold"
            onClick={toggle}
            aria-expanded={!collapsed}
            label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar ([)" : "Collapse sidebar ([)"}
          />
        )}
      </div>
    </aside>
  );
}
