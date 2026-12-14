import { deleteProjectEntities } from "./project-deletion.ts";
import type { Workspace } from "./workspace.ts";

export function projectRepositories(w: Workspace, projectId: string): string[] {
  return w
    .all<{ id: string }>(
      `SELECT id FROM repositories r
     WHERE (project_id=?1 OR EXISTS(
       SELECT 1 FROM project_repositories WHERE repository_id=r.id AND project_id=?1))
     AND NOT EXISTS(
       SELECT 1 FROM project_repositories WHERE repository_id=r.id AND project_id<>?1)
     ORDER BY id`,
      projectId,
    )
    .map((row) => row.id);
}

export function deleteProjectRepositories(w: Workspace, projectId: string, repoIds: string[]) {
  w.run("DELETE FROM project_repositories WHERE project_id=?", projectId);
  if (repoIds.length) {
    const ids = JSON.stringify(repoIds);
    const commits = w.all<{ id: string }>(
      `SELECT c.id FROM commit_references c JOIN entities e ON e.id=c.id
       WHERE c.repository_id IN (SELECT value FROM json_each(?))`,
      ids,
    );
    deleteProjectEntities(w, [...repoIds, ...commits.map((c) => c.id)]);
    w.run(
      "UPDATE checkouts SET repository_id=NULL WHERE repository_id IN (SELECT value FROM json_each(?))",
      ids,
    );
    w.run(
      `UPDATE tower_checkouts SET repository_id=NULL,record=json_set(record,'$.repository_id',NULL)
      WHERE repository_id IN (SELECT value FROM json_each(?))`,
      ids,
    );
    for (const table of ["task_commits", "commit_references", "sources", "scans", "commits"])
      w.run(`DELETE FROM ${table} WHERE repository_id IN (SELECT value FROM json_each(?))`, ids);
    w.run("INSERT INTO pending_git_cache_deletions SELECT value FROM json_each(?)", ids);
    w.run("DELETE FROM repositories WHERE id IN (SELECT value FROM json_each(?))", ids);
  }
  w.run(
    "UPDATE entities SET project_id=NULL WHERE project_id=? AND kind IN ('repository','commit')",
    projectId,
  );
  const shared = w.all<{ id: string; name: string; owner: string }>(
    `SELECT r.id,r.name,(
      SELECT pr.project_id FROM project_repositories pr
      LEFT JOIN repositories other ON other.project_id=pr.project_id AND other.name=r.name
      WHERE pr.repository_id=r.id ORDER BY other.id IS NOT NULL,pr.project_id LIMIT 1
    ) owner FROM repositories r WHERE r.project_id=?`,
    projectId,
  );
  for (const repo of shared) {
    let name = repo.name;
    for (
      let suffix = 1;
      w.one("SELECT 1 FROM repositories WHERE project_id=? AND name=?", repo.owner, name);
      suffix++
    )
      name = `${repo.name} (${repo.id}${suffix === 1 ? "" : `-${suffix}`})`;
    w.run(
      "UPDATE repositories SET project_id=?,name=?,revision=revision+1 WHERE id=?",
      repo.owner,
      name,
      repo.id,
    );
  }
}
