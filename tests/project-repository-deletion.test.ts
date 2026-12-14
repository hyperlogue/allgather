import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER } from "../server/auth.ts";
import { NativeGit } from "../server/native-git.ts";
import { projectRepositories } from "../server/project-repository-deletion.ts";
import { openDatabase } from "../server/storage.ts";
import { UpstreamSync } from "../server/upstream-sync.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type Operation,
  operations,
  type Project,
  type Repository,
  type Task,
} from "../shared/contracts.ts";

test("project deletion purges exclusive repositories, preserves shared indexes and unlinks checkouts", () => {
  const db = openDatabase(":memory:");
  try {
    const w = new Workspace(db);
    const call = <T>(name: Operation, input: Record<string, unknown>) =>
      w.execute(
        name,
        { ...(operations[name].write && { operation_key: randomUUID() }), ...input },
        OWNER,
      ) as T;
    const source = call<Project>("projects_create", { name: "Source" });
    const kept = call<Project>("projects_create", { name: "Kept" });
    const repo = (project: Project, name: string) =>
      call<Repository>("repositories_create", {
        project_id: project.id,
        name,
        upstream_url: `https://example.invalid/${project.slug}/${name}.git`,
        sync_enabled: false,
      });
    const exclusive = repo(source, "exclusive");
    const shared = repo(source, "common");
    const other = repo(kept, "common");
    call("repositories_attach", {
      project_id: kept.id,
      repository_id: shared.id,
      path_prefixes: ["web"],
    });
    const hash = "a".repeat(40);
    const at = w.now();
    for (const repository of [exclusive, shared]) {
      w.history.completeSync(
        repository,
        {
          commits: [
            {
              id: hash,
              parents: [],
              message: repository.name,
              authored_at: at,
              committed_at: at,
              files: [],
              files_complete: true,
              files_observed: true,
            },
          ],
          refs: { main: hash },
          truncated: false,
          cacheMode: "filtered",
          checkpoint: { refs: { main: hash }, depth: 1 },
        },
        at,
      );
    }
    const task = call<Task>("tasks_create", { project_id: kept.id, title: "Remaining task" });
    call("tasks_link_commit", {
      task_id: task.id,
      expected_revision: task.revision,
      repository_id: exclusive.id,
      commit_id: hash,
    });
    call("links_add", { source_id: task.id, target_id: exclusive.id, type: "related" });
    const machine = call<{ id: string }>("machines_create", { name: "Test machine" });
    w.run("INSERT INTO checkouts VALUES('legacy',?,?, '/checkout')", machine.id, exclusive.id);
    w.run(
      "INSERT INTO tower_checkouts VALUES(?, 'tower', ?, ?, ?, 1)",
      machine.id,
      exclusive.id,
      JSON.stringify({ id: "tower", path: "/checkout", repository_id: exclusive.id }),
      at,
    );
    expect(projectRepositories(w, source.id)).toEqual([exclusive.id]);
    const preview = call<{ preview_token: string }>("projects_delete_preview", {
      project_id: source.id,
    });
    call("projects_delete", {
      project_id: source.id,
      expected_revision: source.revision,
      confirm_slug: source.slug,
      preview_token: preview.preview_token,
    });
    expect(w.history.repository(shared.id)).toMatchObject({
      project_links: [{ project_id: kept.id, path_prefixes: ["web"] }],
      upstream_url: shared.upstream_url,
    });
    expect(w.history.repository(other.id).name).toBe("common");
    expect(w.history.repository(shared.id).name).not.toBe("common");
    expect(() => w.history.repository(exclusive.id)).toThrow();
    for (const table of ["commits", "commit_search", "commit_references", "scans", "sources"])
      expect(w.all(`SELECT repository_id FROM ${table}`)).toEqual([{ repository_id: shared.id }]);
    expect(w.graph.relations(task.id)).toEqual([]);
    expect(w.one<Record<string, unknown>>("SELECT repository_id,path FROM checkouts")).toEqual({
      repository_id: null,
      path: "/checkout",
    });
    expect(
      w.one<Record<string, unknown>>(
        "SELECT repository_id,json_extract(record,'$.repository_id') linked FROM tower_checkouts",
      ),
    ).toEqual({ repository_id: null, linked: null });
    expect(w.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});

test("a committed deletion cancels collection and clears only the deleted repository cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-repository-cache-"));
  const db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { allowLocalGit: true });
  const git = new NativeGit(join(root, "cache"), true);
  const sync = new UpstreamSync(w, git, 0);
  try {
    const project = w.execute(
      "projects_create",
      { name: "Git", operation_key: "create" },
      OWNER,
    ) as Project;
    const checkout = join(root, "checkout");
    mkdirSync(checkout);
    const repo = w.execute(
      "repositories_create",
      {
        name: "Source",
        project_id: project.id,
        upstream_url: checkout,
        operation_key: "create-repo",
      },
      OWNER,
    ) as Repository;
    const cache = git.path(repo.id);
    const unrelated = git.path("unrelated");
    mkdirSync(cache, { recursive: true });
    mkdirSync(unrelated);
    const preview = w.execute("projects_delete_preview", { project_id: project.id }, OWNER) as {
      preview_token: string;
    };
    const deletion = {
      project_id: project.id,
      expected_revision: project.revision,
      confirm_slug: project.slug,
      operation_key: "delete",
      preview_token: preview.preview_token,
    };
    expect(() =>
      w.execute("projects_delete", { ...deletion, preview_token: "stale" }, OWNER),
    ).toThrow();
    let aborted = false;
    spyOn(git, "collect").mockImplementation(async (_repo, _checkpoint, signal) => {
      w.execute("projects_delete", deletion, OWNER);
      sync.wake();
      aborted = signal.aborted;
      throw new Error("Collection cancelled");
    });
    await sync.runOnce();
    expect(aborted).toBe(true);
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(checkout)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  } finally {
    await sync.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
