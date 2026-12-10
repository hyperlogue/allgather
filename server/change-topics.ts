import type { LiveDomain, LiveTopic, LiveTopics } from "../shared/live-topics.ts";
import type { AuditedTable } from "./audit.ts";
import type { Workspace } from "./workspace.ts";

const tableDomains: Record<AuditedTable, readonly LiveDomain[]> = {
  artifacts: ["docs"],
  artifact_versions: ["docs"],
  version_files: ["docs"],
  threads: ["docs"],
  comments: ["docs"],
  artifact_comments: ["docs"],
  thread_anchors: ["docs"],
  thread_anchor_frames: ["docs"],
  message_attachments: ["docs"],
  artifact_events: ["docs"],
  viewed_marks: ["docs"],
  thread_claims: ["docs"],
  worker_registrations: ["docs"],
  artifact_notifications: ["docs"],
  projects: ["projects"],
  project_icons: ["projects"],
  project_repositories: ["projects", "repositories"],
  tasks: ["tasks"],
  task_comments: ["tasks"],
  task_blockers: ["tasks"],
  operators: [],
  entities: [],
  relations: ["tasks", "sessions", "docs"],
  agent_sessions: ["sessions"],
  roles: ["roles"],
  repositories: ["repositories"],
  commit_references: ["repositories", "tasks"],
  machines: ["machines"],
  checkouts: ["machines"],
  checkout_observations: ["machines"],
  session_runtimes: ["sessions"],
  transcript_sources: ["sessions"],
  session_commands: ["sessions"],
  session_events: ["sessions"],
  session_event_content: ["sessions"],
  session_requests: ["sessions"],
  session_assets: ["sessions"],
};
const operationDomains: readonly (readonly [RegExp, readonly LiveDomain[]])[] = [
  [/^docs?_|^artifact_/, ["docs"]],
  [/^tasks?_/, ["tasks"]],
  [/^sessions?_|^transcript_/, ["sessions"]],
  [/^roles_/, ["roles"]],
  [/^(machines|checkouts)_/, ["machines"]],
  [/^projects_/, ["projects"]],
  [/^repositories_/, ["repositories", "storage"]],
  [/^links_/, ["tasks", "sessions", "docs"]],
];

export function writeTopics(
  w: Workspace,
  operation: string,
  input: Record<string, unknown>,
  auditId: string,
): LiveTopics {
  const topics = new Set<LiveTopic>();
  const add = (kind: "task" | "session" | "doc", id: unknown) => {
    if (typeof id !== "string" || !id) return;
    if (kind === "session") {
      topics.add(sessionTopic(w, id));
      topics.add(transcriptTopic(w, id));
    } else topics.add(`${kind}:${id}`);
  };
  const entity = (id: unknown) => {
    if (typeof id !== "string") return;
    const kind = w.one<{ kind: string }>("SELECT kind FROM entities WHERE id=?", id)?.kind;
    if (kind === "task" || kind === "session") add(kind, id);
    else if (kind === "artifact") add("doc", id);
  };
  for (const [pattern, domains] of operationDomains)
    if (pattern.test(operation)) for (const domain of domains) topics.add(domain);
  add("task", input.task_id);
  add("session", input.target_session_id);
  add("doc", input.artifact_id);
  for (const row of w.all<{
    entity_type: AuditedTable;
    entity_id: string;
    task_id: string | null;
    related_task_id: string | null;
    session_id: unknown;
    artifact_id: unknown;
    thread_id: unknown;
    source_id: unknown;
    target_id: unknown;
  }>(
    `SELECT DISTINCT entity_type,
       CASE WHEN entity_type IN ('tasks','agent_sessions','artifacts') THEN entity_id ELSE '' END entity_id,
       task_id,related_task_id,
       json_extract(COALESCE(after_value,before_value),'$.session_id') session_id,
       json_extract(COALESCE(after_value,before_value),'$.artifact_id') artifact_id,
       json_extract(COALESCE(after_value,before_value),'$.thread_id') thread_id,
       json_extract(COALESCE(after_value,before_value),'$.source_id') source_id,
       json_extract(COALESCE(after_value,before_value),'$.target_id') target_id
     FROM audit_changes WHERE operation_id=?`,
    auditId,
  )) {
    for (const domain of tableDomains[row.entity_type] ?? []) topics.add(domain);
    add("task", row.task_id);
    add("task", row.related_task_id);
    if (row.entity_type === "tasks") add("task", row.entity_id);
    else if (row.entity_type === "agent_sessions") add("session", row.entity_id);
    else if (row.entity_type === "artifacts") add("doc", row.entity_id);
    else if (row.entity_type === "relations") {
      entity(row.source_id);
      entity(row.target_id);
    }
    add("session", row.session_id);
    add("doc", row.artifact_id);
    if (typeof row.thread_id === "string")
      add(
        "doc",
        w.one<{ artifact_id: string }>("SELECT artifact_id FROM threads WHERE id=?", row.thread_id)
          ?.artifact_id,
      );
  }
  return ["activity", ...topics];
}

export const sessionTopic = (w: Workspace, id: string): LiveTopic =>
  `session:${w.sessions.canonicalId(id)}`;
export const transcriptTopic = (w: Workspace, id: string): LiveTopic =>
  `transcript:${w.sessions.canonicalId(id)}`;
export const sessionChangeTopics = (w: Workspace, id: string): LiveTopics => [
  "sessions",
  sessionTopic(w, id),
  transcriptTopic(w, id),
];
export const runtimeChangeTopics = (w: Workspace, runtimeId: string): LiveTopics => [
  "sessions",
  ...w
    .all<{ session_id: string }>("SELECT session_id FROM session_runtimes WHERE id=?", runtimeId)
    .flatMap((row) => [sessionTopic(w, row.session_id), transcriptTopic(w, row.session_id)]),
];
export const machineSessionTopics = (w: Workspace, machineId: string): LiveTopic[] => [
  ...new Set(
    w
      .all<{ session_id: string }>(
        "SELECT session_id FROM session_runtimes WHERE machine_id=? AND state NOT IN ('ended','error') UNION SELECT session_id FROM session_tower_links WHERE machine_id=?",
        machineId,
        machineId,
      )
      .map((row) => sessionTopic(w, row.session_id)),
  ),
];
export const observedSessionTopics = (
  w: Workspace,
  machineId: string,
  towerIds: readonly string[],
): LiveTopic[] => [
  ...new Set(
    w
      .all<{ session_id: string }>(
        "SELECT session_id FROM session_tower_links WHERE machine_id=? AND tower_id IN (SELECT value FROM json_each(?))",
        machineId,
        JSON.stringify(towerIds),
      )
      .map((row) => sessionTopic(w, row.session_id)),
  ),
];
export const notificationTopics = (w: Workspace, notificationId: string): LiveTopic[] =>
  w
    .all<{ artifact_id: string }>(
      "SELECT artifact_id FROM artifact_notifications WHERE id=?",
      notificationId,
    )
    .map((row): LiveTopic => `doc:${row.artifact_id}`);
