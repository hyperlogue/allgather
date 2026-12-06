import { useEffect, useState } from "react";
import { connectionActorLabel } from "../shared/client-access.ts";
import type {
  AgentSession,
  Assignment,
  Operation,
  Page,
  Project,
  Repository,
  Role,
  Task,
  TaskComment,
  TaskContext,
} from "../shared/contracts.ts";
import { call, mutation } from "./api.ts";
import { ContextLink } from "./context.tsx";
import { CopyId } from "./copy-id.tsx";
import { fullTime, relativeTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { LoadingIndicator } from "./loading-indicator.tsx";
import { scopeFilter, singleProject } from "./project-scope.ts";
import { TaskBlocker, TaskMarkdown } from "./task-blocker.tsx";
import {
  Button,
  Checkbox,
  Chip,
  Dialog,
  EmptyState,
  ErrorText,
  IconButton,
  PageHeading,
  Segmented,
  Select,
  StateDot,
  useAction,
} from "./ui.tsx";

function useDraft<T>(key: string, initial: T): [T, (value: T) => void, () => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? initial;
    } catch {
      return initial;
    }
  });
  return [
    value,
    (v) => {
      setValue(v);
      sessionStorage.setItem(key, JSON.stringify(v));
    },
    () => sessionStorage.removeItem(key),
  ];
}
const parseLabels = (s: string) =>
  s
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const localDateTime = (value: string) => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, -1);
};
const assignmentValue = (a: Assignment | null) => (a ? `${a.kind}:${a.id}` : "");
const parseAssignment = (s: string): Assignment | null =>
  !s
    ? null
    : s === "owner:owner"
      ? { kind: "owner", id: "owner" }
      : { kind: s.startsWith("role:") ? "role" : "session", id: s.slice(s.indexOf(":") + 1) };
function AssignmentField({
  value,
  set,
  roles,
  sessions,
}: {
  value: string;
  set: (s: string) => void;
  roles: Role[];
  sessions: AgentSession[];
}) {
  return (
    <label>
      Assigned to
      <Select value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Unassigned</option>
        <option value="owner:owner">Owner</option>
        {roles.map((r) => (
          <option key={r.id} value={`role:${r.id}`}>
            {r.name} · role
          </option>
        ))}
        {sessions.map((s) => (
          <option key={s.id} value={`session:${s.id}`}>
            {s.label ?? s.id} · session
          </option>
        ))}
      </Select>
    </label>
  );
}
function TaskEditor({
  task,
  project,
  close,
  changed,
  roles,
  sessions,
}: {
  task?: Task;
  project: string;
  close: () => void;
  changed: (id: string) => void;
  roles: Role[];
  sessions: AgentSession[];
}) {
  const [draft, set, clear] = useDraft(`task-draft:${task?.id ?? project}`, {
    project_id: task?.project_id ?? project,
    title: task?.title ?? "",
    body: task?.body ?? "",
    labels: task?.labels.join(", ") ?? "",
    parent_id: task?.parent_id ?? "",
    defer_until: task?.defer_until ?? "",
    assignee: assignmentValue(task?.assignee ?? null),
    revision: task?.revision,
  });
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsError, setProjectsError] = useState("");
  useEffect(() => {
    void call<Project[]>("projects_list", {})
      .then(setProjects)
      .catch((e) => setProjectsError(e.message));
  }, []);
  const { busy, error, run } = useAction();
  return (
    <Dialog title={task ? "Edit task" : "New task"} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const values = {
              project_id: (draft.project_id ?? project) || undefined,
              title: draft.title,
              body: draft.body,
              labels: parseLabels(draft.labels),
              parent_id: draft.parent_id || null,
              defer_until: draft.defer_until ? new Date(draft.defer_until).toISOString() : null,
              assignee: parseAssignment(draft.assignee),
              ...mutation(),
            };
            const t = await call<Task>(
              task ? "tasks_update" : "tasks_create",
              task ? { ...values, task_id: task.id, expected_revision: draft.revision } : values,
            );
            clear();
            changed(t.id);
            close();
          });
        }}
      >
        <label>
          Title
          <input
            required
            maxLength={300}
            value={draft.title}
            onChange={(e) => set({ ...draft, title: e.target.value })}
            placeholder="What needs to happen?"
          />
        </label>
        <label>
          Task body
          <textarea
            rows={8}
            value={draft.body}
            onChange={(e) => set({ ...draft, body: e.target.value })}
            placeholder="Describe the result and what must be true when it is done. Markdown is supported."
          />
        </label>
        <div className="form-grid">
          <label>
            Project
            <Select
              value={draft.project_id ?? project}
              onChange={(e) => set({ ...draft, project_id: e.target.value, parent_id: "" })}
            >
              {!task && <option value="">Infer from parent, otherwise fallback project</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </label>
          <AssignmentField
            value={draft.assignee}
            set={(assignee) => set({ ...draft, assignee })}
            roles={roles}
            sessions={sessions}
          />
          <label>
            Labels
            <input
              value={draft.labels}
              onChange={(e) => set({ ...draft, labels: e.target.value })}
              placeholder="backend, p1"
            />
          </label>
          <label>
            Defer until
            <input
              type="datetime-local"
              step="any"
              value={localDateTime(draft.defer_until)}
              onChange={(e) => set({ ...draft, defer_until: e.target.value })}
            />
          </label>
        </div>
        {task && draft.project_id && draft.project_id !== task.project_id && (
          <p className="hint">Children move with this task. Task IDs and history are preserved.</p>
        )}
        <ErrorText>{projectsError}</ErrorText>
        <p className="hint">
          Deferral uses your local time zone and only affects filtering; the task stays workable.
          {draft.defer_until && (
            <>
              {" "}
              <Button variant="link" onClick={() => set({ ...draft, defer_until: "" })}>
                Clear deferral
              </Button>
            </>
          )}
        </p>
        <details className="form-disclosure">
          <summary>Parent task</summary>
          <label>
            Parent task ID
            <input
              value={draft.parent_id}
              onChange={(e) => set({ ...draft, parent_id: e.target.value })}
            />
          </label>
        </details>
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close}>Keep draft</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {task ? "Save changes" : "Create task"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
function AddPlan({
  project,
  close,
  changed,
}: {
  project: string;
  close: () => void;
  changed: (id: string) => void;
}) {
  const [draft, set, clear] = useDraft("plan-draft:" + project, { title: "", items: "" }),
    { busy, error, run } = useAction();
  return (
    <Dialog title="Add a plan" close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const children = draft.items
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean);
            if (!children.length) throw new Error("Add at least one task");
            const result = await call<{ mapping: Record<string, string> }>("tasks_plan_create", {
              project_id: project || undefined,
              tasks: [
                { key: "epic", title: draft.title },
                ...children.map((title, i) => ({ key: `task-${i}`, title, parent_key: "epic" })),
              ],
              ...mutation(),
            });
            clear();
            changed(result.mapping.epic);
            close();
          });
        }}
      >
        <label>
          Plan title
          <input
            required
            value={draft.title}
            onChange={(e) => set({ ...draft, title: e.target.value })}
          />
        </label>
        <label>
          Tasks, one per line
          <textarea
            rows={8}
            required
            placeholder={"Write the migration notes\nBack up production\nVerify the release bundle"}
            value={draft.items}
            onChange={(e) => set({ ...draft, items: e.target.value })}
          />
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close}>Keep draft</Button>
          <Button variant="primary" disabled={busy} type="submit">
            Create plan
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
function TaskDetail({
  id,
  refresh,
  changed,
  select,
  close,
  repos,
  roles,
  sessions,
}: {
  id: string;
  refresh: number;
  changed: () => void;
  select: (id: string) => void;
  close: () => void;
  repos: Repository[];
  roles: Role[];
  sessions: AgentSession[];
}) {
  const [context, setContext] = useState<TaskContext | null>(null),
    [loadError, setLoadError] = useState(""),
    [edit, setEdit] = useState(
      () => new URLSearchParams(location.search).get("action") === "edit-task",
    ),
    [action, setAction] = useState(""),
    [actionBody, setActionBody] = useState(""),
    [target, setTarget] = useState(""),
    [waiting, setWaiting] = useState("human"),
    [closureLabels, setClosureLabels] = useState(""),
    [assignment, setAssignment] = useState(""),
    [repository, setRepository] = useState(repos[0]?.id ?? ""),
    [commit, setCommit] = useState(""),
    [older, setOlder] = useState<TaskComment[]>([]),
    [reply, setReply] = useState<string | undefined>(),
    [linkLabel, setLinkLabel] = useState("relates_to"),
    [guards, setGuards] = useState({ revision: 0, sequence: 0 });
  const [comment, setComment, clearComment] = useDraft("comment-draft:" + id, ""),
    { busy, error, run } = useAction();
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get("action") === "edit-task") {
      url.searchParams.delete("action");
      history.replaceState(null, "", url);
    }
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh counters reload committed server state.
  useEffect(() => {
    let active = true;
    void call<TaskContext>("tasks_context", { task_id: id })
      .then((c) => {
        if (active) {
          setContext(c);
          setLoadError("");
        }
      })
      .catch((e) => active && setLoadError(e.message));
    return () => {
      active = false;
    };
  }, [id, refresh]);
  if (loadError) return <ErrorText>{loadError}</ErrorText>;
  if (!context) return <p className="muted">Loading task…</p>;
  const c = context,
    t = c.task;
  const mutate = async (name: Operation, values: Record<string, unknown> = {}) => {
    await call(name, { task_id: id, expected_revision: t.revision, ...values, ...mutation() });
    changed();
  };
  const openAction = (name: string) => {
    setGuards({ revision: t.revision, sequence: c.log_sequence });
    setActionBody("");
    setTarget("");
    setClosureLabels(t.labels.join(", "));
    setAction(name);
  };
  const assigned =
    t.assignee?.kind === "owner"
      ? "Owner"
      : t.assignee?.kind === "role"
        ? (roles.find((r) => r.id === t.assignee?.id)?.name ?? t.assignee.id)
        : (sessions.find((s) => s.id === t.assignee?.id)?.label ?? t.assignee?.id);
  return (
    <section className="detail-container" aria-label="Task details">
      <header className="detail-header">
        <div className="detail-top">
          <CopyId value={t.id} />
          <span className={`task-status ${t.status}`}>{t.status}</span>
          <StateDot state={t.status} />
        </div>
        <IconButton icon="close" label="Close task" className="close-detail" onClick={close} />
      </header>
      <div className="task-detail">
        <h2>{t.title}</h2>
        <dl className="task-properties">
          <dt>Assignee</dt>
          <dd>{assigned || <span className="muted">Unassigned</span>}</dd>
          {t.closed_at && (
            <>
              <dt>Completed</dt>
              <dd>{t.is_done ? "Yes" : "No"}</dd>
            </>
          )}
          <dt>Labels</dt>
          <dd>
            <div className="labels">
              {t.labels.length ? (
                t.labels.map((label) => <Chip key={label}>{label}</Chip>)
              ) : (
                <span className="muted">None</span>
              )}
            </div>
          </dd>
          {t.defer_until && (
            <>
              <dt>Deferred until</dt>
              <dd>
                <time dateTime={t.defer_until} title={fullTime(t.defer_until)}>
                  {new Date(t.defer_until).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    year: "numeric",
                  })}{" "}
                  · {relativeTime(t.defer_until)}
                </time>
              </dd>
            </>
          )}
        </dl>
        <div className="task-actions">
          <Button onClick={() => setEdit(true)}>Edit</Button>
          {!t.closed_at ? (
            <>
              <Button
                variant="primary"
                disabled={busy || t.blocked}
                onClick={() => openAction("tasks_resolve")}
              >
                Resolve
              </Button>
              <Button
                onClick={() => {
                  openAction("tasks_handoff");
                  setAssignment(assignmentValue(t.assignee));
                }}
              >
                Hand off
              </Button>
              <Button className="task-actions-end" onClick={() => openAction("tasks_cancel")}>
                Cancel task
              </Button>
            </>
          ) : (
            <Button onClick={() => openAction("tasks_reopen")}>Reopen</Button>
          )}
        </div>
        <ErrorText>{error}</ErrorText>
        <div className={`task-body ${t.body ? "" : "empty"}`}>
          <TaskMarkdown body={t.body || "No description yet."} />
        </div>
        {c.progress && (
          <div className="epic-progress">
            <progress max={c.progress.total || 1} value={c.progress.done} />
            <p>
              {c.progress.done} done · {c.progress.closed_without_completion} closed without
              completion · {c.progress.open} open
            </p>
          </div>
        )}
        {c.children.length > 0 && (
          <section className="detail-section">
            <div className="detail-section-head">
              <h3>Child tasks</h3>
              <span className="count">{c.children.length}</span>
            </div>
            <ul className="child-tasks">
              {c.children.map((child) => (
                <li key={child.id}>
                  <button type="button" onClick={() => select(child.id)}>
                    <StateDot state={child.status} />
                    <span>{child.title}</span>
                    <small>{child.status}</small>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="detail-section">
          <div className="detail-section-head">
            <h3>Blockers</h3>
            {!t.closed_at && (
              <Button className="compact" onClick={() => openAction("tasks_block")}>
                Add a blocker
              </Button>
            )}
          </div>
          {c.blockers.map((b) => (
            <div className="blocker" key={b.id}>
              {b.waiting_on === "task" && (
                <div className="section-line">
                  {b.waiting_on_task_id ? (
                    <Button variant="link" onClick={() => select(b.waiting_on_task_id!)}>
                      {b.waiting_on_task_id} · {b.satisfied ? "Satisfied" : "Waiting"}
                    </Button>
                  ) : (
                    <span>Restricted prerequisite</span>
                  )}
                </div>
              )}
              <TaskBlocker
                blocker={b}
                busy={busy}
                clear={() => {
                  openAction("tasks_clear_blocker");
                  setTarget(b.id);
                }}
                answer={(body) =>
                  void run(async () => {
                    await call("task_comments_add", { task_id: id, body, ...mutation() });
                    changed();
                  })
                }
              />
              <Button
                variant="quiet"
                className="compact blocker-remove"
                disabled={busy}
                onClick={() => {
                  openAction("tasks_remove_blocker");
                  setTarget(b.id);
                }}
              >
                Remove blocker
              </Button>
            </div>
          ))}
          {!c.blockers.some((b) => !b.satisfied) && (
            <p className="detail-empty">No unsatisfied blockers.</p>
          )}
        </section>
        <section className="detail-section">
          <div className="detail-section-head">
            <h3>Evidence and context</h3>
            <div className="heading-actions">
              <Button className="compact" onClick={() => openAction("tasks_link_commit")}>
                Link commit
              </Button>
              <Button className="compact" onClick={() => openAction("links_add")}>
                Add link
              </Button>
            </div>
          </div>
          {!c.related.length && !c.commits.length && (
            <p className="detail-empty">No linked commits, artifacts, or tasks.</p>
          )}
          {c.related.map((r) => (
            <div className="context-row" key={r.id}>
              <span className="context-type">{r.type.replaceAll("_", " ")}</span>
              <ContextLink
                id={r.source_id === id ? r.target_id : r.source_id}
                label={r.source_id === id ? r.target_id : r.source_id}
              />
              {r.reason && <small>{r.reason}</small>}
            </div>
          ))}
          {c.commits.map((commit) => (
            <div className="context-row" key={commit.repository_id + commit.commit_id}>
              <span className="context-type">commit</span>
              <code>{commit.commit_id.slice(0, 12)}</code>
              <small>{commit.verified ? "Metadata available" : "Reference only"}</small>
            </div>
          ))}
        </section>
        <section className="detail-section">
          <div className="detail-section-head">
            <h3>Work log</h3>
            {c.comments.older_count + c.comments.items.length > 0 && (
              <span className="count">{c.comments.older_count + c.comments.items.length}</span>
            )}
          </div>
          {c.comments.older_count > older.length && (
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const cursor = Math.max(0, c.comments.older_count - older.length - 50),
                    page = await call<Page<TaskComment>>("task_comments_list", {
                      task_id: id,
                      cursor,
                      limit: Math.min(50, c.comments.older_count - older.length),
                    });
                  setOlder([...page.items, ...older]);
                })
              }
            >
              Load older comments
            </Button>
          )}
          <ol className="comments">
            {[...older, ...c.comments.items].map((entry) => {
              const actor = connectionActorLabel(entry.connection, entry.operator_name);
              return (
                <li key={entry.id} className={entry.operator_kind === "agent" ? "agent" : ""}>
                  <span className="comment-avatar" aria-hidden="true">
                    {actor.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="comment-main">
                    <p className="comment-meta">
                      <strong>{actor}</strong>
                      {entry.role_name && <span>{entry.role_name}</span>}
                      <time dateTime={entry.created_at} title={fullTime(entry.created_at)}>
                        {relativeTime(entry.created_at)}
                      </time>
                      {entry.session_id && (
                        <span className="comment-session">{entry.session_id}</span>
                      )}
                    </p>
                    {entry.reply_to && (
                      <p className="comment-reply-to">Reply to {entry.reply_to}</p>
                    )}
                    <TaskMarkdown body={entry.body} />
                    <Button
                      variant="quiet"
                      className="comment-reply"
                      onClick={() => setReply(entry.id)}
                    >
                      Reply
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
          <form
            className="comment-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await call("task_comments_add", {
                  task_id: id,
                  body: comment,
                  reply_to: reply,
                  ...mutation(),
                });
                setComment("");
                clearComment();
                setReply(undefined);
                changed();
              });
            }}
          >
            <label>
              <span className="sr-only">{reply ? "Reply" : "Add a comment"}</span>
              <textarea
                rows={3}
                required
                value={comment}
                placeholder={reply ? `Reply to ${reply}` : "Add to the work log…"}
                onChange={(e) => setComment(e.target.value)}
              />
            </label>
            <div className="comment-form-actions">
              {reply && (
                <Button variant="quiet" onClick={() => setReply(undefined)}>
                  Cancel reply
                </Button>
              )}
              <Button type="submit" variant="primary" disabled={busy || !comment.trim()}>
                Add comment
              </Button>
            </div>
          </form>
        </section>
      </div>
      {edit && (
        <TaskEditor
          task={t}
          project={t.project_id}
          close={() => setEdit(false)}
          changed={() => changed()}
          roles={roles}
          sessions={sessions}
        />
      )}
      {action && (
        <Dialog
          title={
            {
              tasks_handoff: "Hand off work",
              tasks_resolve: "Resolve task",
              tasks_cancel: "Cancel task",
              tasks_reopen: "Reopen task",
              tasks_block: "Add a blocker",
              tasks_clear_blocker: "Clear blocker",
              tasks_remove_blocker: "Remove blocker",
              tasks_link_commit: "Link commit",
              links_add: "Add context link",
            }[action] ?? action
          }
          close={() => setAction("")}
          size="sm"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const values: Record<string, unknown> = { expected_revision: guards.revision };
                if (action === "tasks_handoff") {
                  values.assignee = parseAssignment(assignment);
                  values.expected_log_sequence = guards.sequence;
                  values.comment = actionBody;
                }
                if (
                  [
                    "tasks_resolve",
                    "tasks_cancel",
                    "tasks_clear_blocker",
                    "tasks_remove_blocker",
                  ].includes(action)
                )
                  values.comment = actionBody;
                if (action === "tasks_reopen") values.reason = actionBody;
                if (["tasks_clear_blocker", "tasks_remove_blocker"].includes(action))
                  values.blocker_id = target;
                if (["tasks_resolve", "tasks_cancel"].includes(action))
                  values.labels = parseLabels(closureLabels);
                if (action === "tasks_block") {
                  values.body = actionBody;
                  values.waiting_on = waiting;
                  if (waiting === "task") values.waiting_on_task_id = target;
                }
                if (action === "tasks_link_commit") {
                  values.repository_id = repository;
                  values.commit_id = commit;
                }
                if (action === "links_add")
                  await call("links_add", {
                    source_id: id,
                    target_id: target,
                    type: linkLabel,
                    reason: actionBody,
                    ...mutation(),
                  });
                else await mutate(action as Operation, values);
                setAction("");
                setActionBody("");
                setTarget("");
                changed();
              });
            }}
          >
            {action === "tasks_handoff" && (
              <AssignmentField
                value={assignment}
                set={setAssignment}
                roles={roles}
                sessions={sessions}
              />
            )}
            {action === "tasks_block" && (
              <label>
                Waiting on
                <Select value={waiting} onChange={(e) => setWaiting(e.target.value)}>
                  <option value="human">Human</option>
                  <option value="task">Task</option>
                  <option value="external">External</option>
                </Select>
              </label>
            )}
            {(action === "links_add" || (action === "tasks_block" && waiting === "task")) && (
              <label>
                {action === "links_add" ? "Target entity ID" : "Prerequisite task ID"}
                <input required value={target} onChange={(e) => setTarget(e.target.value)} />
              </label>
            )}
            {action === "links_add" && (
              <label>
                Link label
                <input required value={linkLabel} onChange={(e) => setLinkLabel(e.target.value)} />
              </label>
            )}
            {action === "tasks_link_commit" && (
              <>
                <label>
                  Repository
                  <Select
                    required
                    value={repository}
                    onChange={(e) => setRepository(e.target.value)}
                  >
                    <option value="">Choose a repository</option>
                    {repos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <label>
                  Full commit hash
                  <input required value={commit} onChange={(e) => setCommit(e.target.value)} />
                </label>
              </>
            )}
            {action !== "tasks_link_commit" && (
              <label>
                Context
                <textarea
                  required={!["links_add", "tasks_resolve", "tasks_cancel"].includes(action)}
                  rows={4}
                  value={actionBody}
                  onChange={(e) => setActionBody(e.target.value)}
                />
              </label>
            )}
            {["tasks_resolve", "tasks_cancel"].includes(action) && (
              <label>
                Closure labels
                <input
                  value={closureLabels}
                  onChange={(e) => setClosureLabels(e.target.value)}
                  placeholder="Optional reasons, separated by commas"
                />
              </label>
            )}
            <ErrorText>{error}</ErrorText>
            <div className="actions">
              <Button onClick={() => setAction("")}>Cancel</Button>
              <Button
                type="submit"
                variant={
                  ["tasks_cancel", "tasks_remove_blocker"].includes(action) ? "danger" : "primary"
                }
                disabled={busy}
              >
                Save
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}
const taskViews: readonly (readonly [string, string])[] = [
  ["all", "All"],
  ["open", "Open"],
  ["owner", "Needs owner"],
  ["blocked", "Blocked"],
  ["closed", "Closed"],
];
export function TasksView({
  scope,
  title,
  repos,
  refresh,
  changed,
}: {
  scope: string[];
  title: string;
  repos: Repository[];
  refresh: number;
  changed: () => void;
  newProject: () => void;
}) {
  const project = singleProject(scope);
  const [page, setPage] = useState<Page<Task>>({ items: [], total: 0, next_cursor: null }),
    [selected, setSelected] = useState(new URLSearchParams(location.search).get("task") ?? ""),
    [query, setQuery] = useState(""),
    [view, setView] = useState("all"),
    [labels, setLabels] = useState(""),
    [assignedRole, setAssignedRole] = useState(""),
    [sort, setSort] = useState("created"),
    [before, setBefore] = useState(""),
    [undated, setUndated] = useState(true),
    [cursor, setCursor] = useState(0),
    [roles, setRoles] = useState<Role[]>([]),
    [sessions, setSessions] = useState<AgentSession[]>([]),
    [error, setError] = useState(""),
    [create, setCreate] = useState(false),
    [plan, setPlan] = useState(false),
    [loadedKey, setLoadedKey] = useState("");
  const viewKey = JSON.stringify([
    scope,
    query,
    view,
    labels,
    assignedRole,
    sort,
    before,
    undated,
    cursor,
  ]);
  const loading = loadedKey !== viewKey;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh counters reload committed server state.
  useEffect(() => {
    let live = true;
    void Promise.all([
      call<Page<Task>>(view === "available" ? "tasks_ready" : "tasks_search", {
        ...scopeFilter(scope),
        query,
        status: ["open", "blocked", "closed"].includes(view) ? view : undefined,
        needs_owner: view === "owner" ? true : undefined,
        labels_all: parseLabels(labels),
        assignee: assignedRole ? { kind: "role", id: assignedRole } : undefined,
        sort,
        deferred_before: before ? new Date(before).toISOString() : undefined,
        include_undated: undated,
        cursor,
      }),
      call<Role[]>("roles_list"),
      call<Page<AgentSession>>("sessions_list", { limit: 100 }),
    ])
      .then(([p, r, s]) => {
        if (live) {
          setPage(p);
          setRoles(r);
          setSessions(s.items);
          setError("");
          setLoadedKey(viewKey);
        }
      })
      .catch((e) => {
        if (!live) return;
        setError(e.message);
        setLoadedKey(viewKey);
      });
    return () => {
      live = false;
    };
  }, [viewKey, refresh]);
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get("action") !== "new-task") return;
    url.searchParams.delete("action");
    history.replaceState(null, "", url);
    setCreate(true);
  }, []);
  const group = (task: Task) => task.status;
  const activeFilters = [labels, assignedRole, before].filter(Boolean).length;
  const assigneeName = (task: Task) =>
    task.assignee?.kind === "owner"
      ? "Owner"
      : task.assignee?.kind === "role"
        ? (roles.find((r) => r.id === task.assignee?.id)?.name ?? "Role")
        : task.assignee?.kind === "session"
          ? (sessions.find((s) => s.id === task.assignee?.id)?.label ?? task.assignee.id)
          : undefined;
  const ordered = loading
    ? []
    : (["blocked", "open", "closed"] as const).flatMap((state) =>
        page.items.filter((task) => group(task) === state),
      );
  const select = (id: string) => {
      setSelected(id);
      const url = new URL(location.href);
      if (id) url.searchParams.set("task", id);
      else url.searchParams.delete("task");
      history.replaceState(null, "", url);
    },
    created = (id: string) => {
      select(id);
      changed();
    };
  return (
    <>
      <PageHeading>
        <div>
          <h1>{title}</h1>
          <p>{loading ? "Loading tasks…" : `${page.total} tasks`}</p>
        </div>
        <div className="heading-actions">
          <Button
            disabled={scope.length > 1}
            title={scope.length > 1 ? "Choose one project to add a plan" : undefined}
            onClick={() => setPlan(true)}
          >
            Add a plan
          </Button>
          <Button
            variant="primary"
            disabled={scope.length > 1}
            title={scope.length > 1 ? "Choose one project to add a task" : undefined}
            onClick={() => setCreate(true)}
          >
            New task
          </Button>
        </div>
      </PageHeading>
      <div className="task-toolbar">
        <Segmented
          label="Task view"
          options={taskViews}
          value={view}
          change={(key) => {
            setView(key);
            setCursor(0);
          }}
        />
        <label className="search">
          <span className="sr-only">Search tasks</span>
          <Icon name="search" />
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCursor(0);
            }}
            placeholder="Search tasks"
          />
        </label>
        <details className="filter-details">
          <summary>
            Filters
            {activeFilters > 0 && <span className="filter-count">{activeFilters}</span>}
          </summary>
          <div className="filter-grid">
            <label>
              All labels
              <input
                value={labels}
                onChange={(e) => {
                  setLabels(e.target.value);
                  setCursor(0);
                }}
                placeholder="backend, p0"
              />
            </label>
            <label>
              Assigned role
              <Select
                value={assignedRole}
                onChange={(e) => {
                  setAssignedRole(e.target.value);
                  setCursor(0);
                }}
              >
                <option value="">Any role</option>
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </label>
            <label>
              Order
              <Select value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="created">Created</option>
                <option value="updated">Updated</option>
                <option value="title">Title</option>
              </Select>
            </label>
            <label>
              Defer until before
              <input
                type="datetime-local"
                value={before}
                onChange={(e) => {
                  setBefore(e.target.value);
                  setCursor(0);
                }}
              />
            </label>
            <Checkbox
              label="Include tasks without a date"
              checked={undated}
              onChange={(e) => setUndated(e.target.checked)}
            />
          </div>
        </details>
      </div>
      <ErrorText>{error}</ErrorText>
      <div className={`work-area ${selected ? "has-detail" : ""}`}>
        <section className="task-list" aria-label="Tasks" aria-busy={loading}>
          {ordered.map((task) => (
            <div key={task.id} className={`task-row ${selected === task.id ? "selected" : ""}`}>
              <StateDot state={group(task)} />
              <span className="task-id">
                <CopyId value={task.id}>{task.id.slice(-8)}</CopyId>
              </span>
              <button type="button" className="task-row-open" onClick={() => select(task.id)}>
                <span className="task-row-main">
                  <strong>{task.title}</strong>
                  {task.child_count > 0 && <small>{task.child_count} child tasks</small>}
                </span>
                {task.blocked && (
                  <Chip tone={task.needs_owner ? "action" : "warning"}>
                    {task.needs_owner ? "Needs human" : "Blocked"}
                  </Chip>
                )}
                <span className="task-row-labels">
                  {task.labels.slice(0, 2).map((label) => (
                    <Chip key={label}>{label}</Chip>
                  ))}
                  {task.labels.length > 2 && (
                    <span className="label-more">+{task.labels.length - 2}</span>
                  )}
                </span>
                <span
                  className={`task-row-assignee ${task.assignee?.kind ?? "none"}`}
                  title={assigneeName(task) ? `Assigned to ${assigneeName(task)}` : "Unassigned"}
                >
                  {assigneeName(task)?.slice(0, 1).toUpperCase()}
                </span>
              </button>
            </div>
          ))}
          {loading && <LoadingIndicator label="Loading tasks…" />}
          {!loading && !page.items.length && (
            <EmptyState title="No tasks in this view">
              Create work or adjust the filters.
            </EmptyState>
          )}
          {(cursor > 0 || page.next_cursor !== null) && (
            <div className="pagination">
              <span className="muted small">
                {cursor + 1}–{cursor + page.items.length} of {page.total}
              </span>
              <span className="pagination-buttons">
                <Button
                  disabled={loading || !cursor}
                  onClick={() => setCursor(Math.max(0, cursor - 50))}
                >
                  Previous
                </Button>
                <Button
                  disabled={loading || page.next_cursor === null}
                  onClick={() => setCursor(page.next_cursor!)}
                >
                  Next
                </Button>
              </span>
            </div>
          )}
        </section>
        {selected && (
          <TaskDetail
            key={selected}
            id={selected}
            refresh={refresh}
            changed={changed}
            select={select}
            close={() => select("")}
            repos={repos}
            roles={roles}
            sessions={sessions}
          />
        )}
      </div>
      {create && (
        <TaskEditor
          project={project}
          close={() => setCreate(false)}
          changed={created}
          roles={roles}
          sessions={sessions}
        />
      )}{" "}
      {plan && <AddPlan project={project} close={() => setPlan(false)} changed={created} />}
    </>
  );
}
