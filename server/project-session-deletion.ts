import { AppError } from "../shared/contracts.ts";
import { deleteProjectEntities } from "./project-deletion.ts";
import type { Workspace } from "./workspace.ts";

export function projectSessions(w: Workspace, projectId: string) {
  const candidates = w.all<{ id: string }>(
    `
    SELECT m.session_id id FROM session_members m JOIN session_projects p ON p.session_id=m.member_id
    GROUP BY m.session_id HAVING MIN(p.project_id)=?1 AND MAX(p.project_id)=?1`,
    projectId,
  );
  if (!candidates.length) return [];
  const shared = w.all<{ id: string }>(
    `
    WITH other_docs AS (SELECT id FROM docs WHERE project_id IS NOT ?1),
      other_tasks AS (SELECT id,assignee FROM tasks WHERE project_id!=?1),
      used(id) AS (
        SELECT creator_session_id FROM docs WHERE id IN other_docs
        UNION ALL SELECT publisher_session_id FROM doc_versions WHERE doc_id IN other_docs
        UNION ALL SELECT c.agent_session_id FROM thread_claims c JOIN threads t ON c.thread_id=t.id WHERE t.doc_id IN other_docs
        ${["threads", "comments", "thread_anchors", "doc_comments", "doc_events"].map((table) => `UNION ALL SELECT agent_session_id FROM ${table} WHERE doc_id IN other_docs`).join("\n")}
        UNION ALL SELECT session_id FROM task_comments WHERE task_id IN (SELECT id FROM other_tasks)
        UNION ALL SELECT session_id FROM task_watchers WHERE task_id IN (SELECT id FROM other_tasks)
        UNION ALL SELECT json_extract(assignee,'$.id') FROM other_tasks WHERE json_extract(assignee,'$.kind')='session'
        UNION ALL SELECT n.session_id FROM doc_notifications n JOIN entities e ON e.id=n.doc_id WHERE e.project_id IS NOT ?1
      ) SELECT DISTINCT m.session_id id FROM used JOIN session_members m ON m.member_id=used.id`,
    projectId,
  );
  const keep = new Set(shared.map((row) => row.id));
  return candidates.map((row) => row.id).filter((id) => !keep.has(id));
}

const members =
  "SELECT member_id FROM session_members WHERE session_id IN (SELECT value FROM json_each(?1))";

export function projectSessionEntities(w: Workspace, sessionIds: string[]) {
  if (!sessionIds.length) return [];
  return w
    .all<{ id: string }>(
      `SELECT id FROM entities WHERE id IN (
    ${members}
    UNION ALL SELECT id FROM session_events WHERE session_id IN (${members})
    UNION ALL SELECT id FROM session_runtimes WHERE session_id IN (${members})
  )`,
      JSON.stringify(sessionIds),
    )
    .map((row) => row.id);
}

export function deleteProjectSessions(w: Workspace, projectId: string, sessionIds: string[]) {
  w.run("DELETE FROM session_projects WHERE project_id=?", projectId);
  if (!sessionIds.length) return;
  const ids = JSON.stringify(sessionIds);
  const scoped = `session_id IN (${members})`;
  if (
    w.one(
      `SELECT 1 FROM session_runtimes WHERE ${scoped} AND state NOT IN ('ended','error') LIMIT 1`,
      ids,
    )
  )
    throw new AppError(
      "session_active",
      "End active project sessions before deleting this project",
      409,
    );
  deleteProjectEntities(w, projectSessionEntities(w, sessionIds));
  w.run(
    `UPDATE transcript_files SET session_id=NULL,deleted_at=COALESCE(deleted_at,?2),sha256=NULL,content_sha256=NULL,content_length=0,cwd=NULL,cleanup_pending=1 WHERE ${scoped}`,
    ids,
    w.now(),
  );
  w.run(
    `DELETE FROM private_request_metadata WHERE request_id IN (SELECT id FROM session_requests WHERE ${scoped})`,
    ids,
  );
  w.run(
    `DELETE FROM runtime_losses WHERE runtime_id IN (SELECT id FROM session_runtimes WHERE ${scoped})`,
    ids,
  );
  for (const table of ["command_authority", "command_receipts"])
    w.run(
      `DELETE FROM ${table} WHERE command_id IN (SELECT id FROM session_commands WHERE ${scoped})`,
      ids,
    );
  w.run(
    `DELETE FROM session_messages WHERE sender IN (${members}) OR recipient IN (${members})`,
    ids,
  );
  w.run(`DELETE FROM session_timeline WHERE ${scoped}`, ids);
  w.run("PRAGMA defer_foreign_keys=ON");
  const events = w.all<{ id: string }>(
    `DELETE FROM session_events WHERE ${scoped} RETURNING id`,
    ids,
  );
  w.run(
    "DELETE FROM session_event_content WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify(events.map((row) => row.id)),
  );
  for (const table of [
    "session_requests",
    "session_commands",
    "session_assets",
    "transcript_sources",
    "session_runtimes",
    "session_alias_origins",
    "session_aliases",
    "session_identities",
    "session_identity_warnings",
    "session_tower_links",
    "transcript_deletions",
    "task_watch_updates",
  ])
    w.run(`DELETE FROM ${table} WHERE ${scoped}`, ids);
  w.run(`DELETE FROM agent_sessions WHERE id IN (${members})`, ids);
}
