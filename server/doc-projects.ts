import type { Database } from "bun:sqlite";
import { AppError, can, type Principal, type ProjectGuide } from "../shared/contracts.ts";
import { DocError, optionalText } from "../shared/doc-validation.ts";
import type { DocProject } from "../shared/docs.ts";
import { normalizeGitRemote } from "../shared/git-remote.ts";
import type { Workspace } from "./workspace.ts";

function linkedProjects(
  db: Database,
  keys: Set<string>,
  visible?: (repository: string) => boolean,
) {
  const rows = db
    .query<
      { repository_id: string; project_id: string; upstream_url: string; url_aliases: string },
      []
    >(
      "SELECT p.repository_id,p.project_id,r.upstream_url,r.url_aliases FROM project_repositories p JOIN repositories r ON r.id=p.repository_id WHERE r.upstream_url IS NOT NULL",
    )
    .all();
  const projects = new Set<string>();
  for (const row of rows) {
    const matches = [row.upstream_url, ...JSON.parse(row.url_aliases)].some((url) => {
      const remote = normalizeGitRemote(url);
      return remote && keys.has(remote.key);
    });
    if (matches && (!visible || visible(row.repository_id))) projects.add(row.project_id);
  }
  return [...projects];
}

export function projectGuide(w: Workspace, urls: string[], principal: Principal): ProjectGuide[] {
  if (!can(principal, "repositories:read") || !can(principal, "docs:read"))
    throw new AppError("forbidden", "Project guides require repositories:read and docs:read", 403);
  const pages = w.docs?.store.pages;
  if (!pages) throw new AppError("storage_unavailable", "Doc storage is not configured", 503);
  const keys = new Set(
    urls.map((url) => {
      const remote = normalizeGitRemote(url);
      if (!remote) throw new AppError("invalid_remote", "Use a network Git remote");
      return remote.key;
    }),
  );
  const ids = linkedProjects(w.db, keys, (id) => w.access.repository(id));
  return w
    .all<Pick<ProjectGuide, "project_id" | "name" | "slug" | "readme_doc_id">>(
      `SELECT p.id AS project_id, p.name, p.slug, r.doc_id AS readme_doc_id
     FROM projects p JOIN project_readmes r ON r.project_id=p.id
     WHERE p.archived_at IS NULL AND p.id IN (SELECT value FROM json_each(?))
     ORDER BY p.name, p.id`,
      JSON.stringify(ids),
    )
    .map((project) => {
      const { revision, blocks } = pages.read(project.readme_doc_id);
      return { ...project, revision, blocks };
    });
}

// Allgather owns projects and repository membership. Docs only select an
// existing project, explicitly or from an unambiguous upstream URL.
export class DocProjects {
  constructor(private db: Database) {}

  list(): DocProject[] {
    return this.db
      .query<DocProject, []>(
        "SELECT id,name,NULL AS remoteUrl,created_at AS createdAt FROM projects WHERE archived_at IS NULL ORDER BY name,id",
      )
      .all();
  }

  resolve(body: Record<string, unknown>): string | null {
    if ("projectId" in body) {
      const id = optionalText(body.projectId, "projectId", 160);
      return id === null ? null : this.active(id);
    }
    const remote = normalizeGitRemote(body.remoteUrl);
    if (!remote) return null;
    const projects = linkedProjects(this.db, new Set([remote.key]));
    return projects.length === 1 ? this.active(projects[0]) : null;
  }

  private active(id: string) {
    const project = this.db
      .query<{ archived_at: string | null }, [string]>(
        "SELECT archived_at FROM projects WHERE id=?",
      )
      .get(id);
    if (!project) throw new DocError("Project not found", 404);
    if (project.archived_at) throw new DocError("Restore the archived project first", 409);
    return id;
  }
}
