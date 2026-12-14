import { AppError, type Project, type ProjectDeletePreview } from "../shared/contracts.ts";
import { deleteProjectRepositories, projectRepositories } from "./project-repository-deletion.ts";
import {
  deleteProjectSessions,
  projectSessionEntities,
  projectSessions,
} from "./project-session-deletion.ts";
import { digest, type Workspace } from "./workspace.ts";

const touchesEntities =
  "source_id IN (SELECT value FROM json_each(?1)) OR target_id IN (SELECT value FROM json_each(?1))";

function deletionPlan(w: Workspace, project: Project) {
  const tasks = w.all<{ id: string; revision: number }>(
    "SELECT id,revision FROM tasks WHERE project_id=? ORDER BY id",
    project.id,
  );
  const documents = w.all(
    `SELECT d.id,d.state,d.updated_at,d.next_seq,d.discussion_revision,p.revision
     FROM docs d LEFT JOIN document_pages p ON p.document_id=d.id WHERE d.project_id=? ORDER BY d.id`,
    project.id,
  );
  const sessions = projectSessions(w, project.id).sort();
  const repositories = projectRepositories(w, project.id).sort();
  const memberships = w.all(
    `SELECT 'session' AS kind,session_id AS id FROM session_projects WHERE project_id=?1
     UNION ALL SELECT 'repository',repository_id FROM project_repositories WHERE project_id=?1
     ORDER BY 1,2`,
    project.id,
  );
  const entities = w
    .all<{ id: string }>(
      "SELECT id FROM entities WHERE project_id=? AND kind NOT IN ('repository','commit') ORDER BY id",
      project.id,
    )
    .map((row) => row.id);
  const commits = w
    .all<{ id: string }>(
      `SELECT c.id FROM commit_references c JOIN entities e ON e.id=c.id
       WHERE c.repository_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(repositories),
    )
    .map((row) => row.id);
  const affected = [
    ...entities,
    ...projectSessionEntities(w, sessions),
    ...repositories,
    ...commits,
  ].sort();
  const links = w.all<{ id: string }>(
    `SELECT id FROM relations WHERE ${touchesEntities} ORDER BY id`,
    JSON.stringify(affected),
  );
  const blockers = w.all<{ id: string }>(
    `SELECT b.id FROM task_blockers b JOIN tasks t ON t.id=b.task_id
     WHERE t.project_id!=?1 AND b.waiting_on_task_id IN (SELECT id FROM tasks WHERE project_id=?1) ORDER BY b.id`,
    project.id,
  );
  const preview = {
    tasks: tasks.length,
    documents: documents.length,
    sessions: sessions.length,
    repositories: repositories.length,
    links: links.length,
    external_blockers: blockers.length,
    preview_token: digest(
      JSON.stringify([
        project.id,
        project.revision,
        tasks,
        documents,
        sessions,
        repositories,
        memberships,
        affected,
        links,
        blockers,
      ]),
    ),
  };
  return { preview, entities, sessions, repositories };
}

export function projectDeletePreview(w: Workspace, project: Project): ProjectDeletePreview {
  return deletionPlan(w, project).preview;
}

export function deleteProjectEntities(w: Workspace, ids: string[]) {
  if (!ids.length) return;
  const json = JSON.stringify(ids);
  w.run(`DELETE FROM relations WHERE ${touchesEntities}`, json);
  if (w.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_relations'"))
    w.run(`DELETE FROM legacy_relations WHERE ${touchesEntities}`, json);
  w.run(
    "DELETE FROM document_original_work WHERE entity_id IN (SELECT value FROM json_each(?))",
    json,
  );
  w.run("DELETE FROM entities WHERE id IN (SELECT value FROM json_each(?))", json);
}

function deleteLegacyTasks(w: Workspace, projectId: string) {
  if (!w.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_tasks'")) return;
  w.run(
    `UPDATE legacy_tasks SET project_id=t.project_id FROM tasks t WHERE t.id=legacy_tasks.id
    AND legacy_tasks.project_id!=t.project_id AND (legacy_tasks.project_id=?1 OR t.project_id=?1)`,
    projectId,
  );
  const ids = "SELECT id FROM legacy_tasks WHERE project_id=?1";
  if (!w.one(`${ids} LIMIT 1`, projectId)) return;
  w.run(`DELETE FROM legacy_handoffs WHERE task_id IN (${ids})`, projectId);
  w.run(`DELETE FROM legacy_task_comments WHERE task_id IN (${ids})`, projectId);
  w.run(`DELETE FROM legacy_task_blockers WHERE task_id IN (${ids})`, projectId);
  w.run(`DELETE FROM task_commits WHERE task_id IN (${ids})`, projectId);
  w.run(
    `DELETE FROM legacy_task_relations WHERE task_id IN (${ids}) OR source_id IN (${ids})`,
    projectId,
  );
  w.run(
    `DELETE FROM legacy_dependencies WHERE task_id IN (${ids}) OR depends_on IN (${ids})`,
    projectId,
  );
  w.run(`UPDATE legacy_tasks SET parent_id=NULL WHERE parent_id IN (${ids})`, projectId);
  w.run(`UPDATE legacy_tasks SET epic_id=NULL WHERE epic_id IN (${ids})`, projectId);
  w.run("DELETE FROM legacy_tasks WHERE project_id=?", projectId);
}

function deleteTasks(w: Workspace, projectId: string) {
  deleteLegacyTasks(w, projectId);
  const ids = "SELECT id FROM tasks WHERE project_id=?1";
  w.run(
    `UPDATE tasks SET revision=revision+1,updated_at=?2 WHERE project_id!=?1
    AND id IN (SELECT task_id FROM task_blockers WHERE waiting_on_task_id IN (${ids}))`,
    projectId,
    w.now(),
  );
  w.run(
    `DELETE FROM task_blockers WHERE task_id IN (${ids}) OR waiting_on_task_id IN (${ids})`,
    projectId,
  );
  w.run(`DELETE FROM task_watch_updates WHERE task_id IN (${ids})`, projectId);
  w.run(`DELETE FROM task_watchers WHERE task_id IN (${ids})`, projectId);
  w.run(`DELETE FROM task_comments WHERE task_id IN (${ids})`, projectId);
  w.run("DELETE FROM tasks WHERE project_id=?", projectId);
}

export function deleteProject(
  w: Workspace,
  project: Project,
  confirmSlug: string,
  previewToken: string,
) {
  if (confirmSlug !== project.slug)
    throw new AppError("confirmation_mismatch", "Enter the exact project slug to confirm deletion");
  const { preview, entities, sessions, repositories } = deletionPlan(w, project);
  if (previewToken !== preview.preview_token)
    throw new AppError("preview_stale", "Project contents changed. Preview deletion again.", 409);
  for (const row of w.all<{ doc_id: string }>(
    "SELECT DISTINCT doc_id FROM doc_notifications WHERE doc_id IN (SELECT id FROM entities WHERE project_id=?) AND command_id IS NOT NULL",
    project.id,
  ))
    w.docs?.notifications.cancelQueued(row.doc_id, "Project deleted before notification dispatch");
  w.run("DELETE FROM docs WHERE project_id=?", project.id);
  deleteTasks(w, project.id);
  deleteProjectEntities(w, entities);
  deleteProjectSessions(w, project.id, sessions);
  deleteProjectRepositories(w, project.id, repositories);
  w.run("DELETE FROM projects WHERE id=?", project.id);
  return { id: project.id, deleted: true, ...preview };
}

export function finishProjectDeletion(w: Workspace, auditId: string) {
  if (!w.docs) return;
  for (const row of w.all<{ entity_id: string }>(
    "SELECT entity_id FROM audit_events WHERE operation_id=? AND entity_type='docs' AND change_kind='delete'",
    auditId,
  )) {
    w.docs.reviewActivity.clear(row.entity_id);
    w.docs.previews.revokeDoc(row.entity_id);
    w.docs.watches.changed(
      "docs_delete",
      { doc_id: row.entity_id },
      { role: "human", sessionId: null },
    );
  }
}
