import { expect, test } from "bun:test";
import { fixtureResources } from "../scripts/fixture-auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Operation, Principal } from "../shared/contracts.ts";
import { mcpOperationScopes } from "../shared/mcp-surface.ts";
import { permissions } from "../shared/permissions.ts";

test("a launch grant cannot prompt, stop, resume or answer native agent permission requests", () => {
  const db = openDatabase(":memory:"),
    w = new Workspace(db);
  const principal: Principal = {
    id: "launch-only",
    kind: "client",
    resources: fixtureResources,
    inlet: "api",
    scopes: ["sessions:launch"],
  };
  try {
    for (const name of [
      "session_prompt",
      "session_cancel",
      "session_resume",
      "session_reply",
      "session_configure",
      "session_reconcile",
    ] as Operation[])
      expect(() => w.execute(name, {}, principal)).toThrow("Scope sessions:");
    expect(w.all("SELECT * FROM session_commands")).toHaveLength(0);
    expect(w.all("SELECT * FROM session_runtimes")).toHaveLength(0);
  } finally {
    db.close();
  }
});

test("doc contribution, project writes and repository settings do not share broad write grants", () => {
  const db = openDatabase(":memory:"),
    w = new Workspace(db);
  const principal: Principal = {
    id: "contributor",
    kind: "client",
    resources: fixtureResources,
    inlet: "api",
    scopes: ["docs:contribute", "tasks:write", "commits:read"],
  };
  try {
    for (const name of [
      "docs_delete",
      "docs_trash",
      "docs_restore",
      "doc_threads_delete",
      "projects_create",
      "projects_update",
      "projects_archive",
      "projects_restore",
      "projects_delete_preview",
      "projects_delete",
      "repositories_create",
      "repositories_update",
    ] as Operation[])
      expect(() => w.execute(name, {}, principal)).toThrow("Scope ");
    for (const scope of [
      "admin",
      "sessions:reply",
      "sessions:configure",
      "sessions:reconcile",
      "repositories:write",
      "repositories:sync",
      "projects:delete",
    ])
      expect(mcpOperationScopes).not.toContain(scope);
    for (const scope of ["docs:notify", "docs:purge", "docs:manage"] as const) {
      expect(mcpOperationScopes).toContain(scope);
      expect(permissions[scope].defaultAllowed).toBe(false);
    }
    for (const op of ["docs_trash", "docs_delete"] as const)
      expect(() => w.execute(op, {}, { ...principal, scopes: ["docs:manage"] })).toThrow(
        "Scope docs:purge",
      );
    expect(() => w.execute("docs_restore", {}, { ...principal, scopes: ["docs:purge"] })).toThrow(
      "Scope docs:manage",
    );
    expect(permissions["projects:delete"].defaultAllowed).toBe(false);
    expect(() =>
      w.execute("projects_delete", {}, { ...principal, scopes: ["projects:write"] }),
    ).toThrow("Scope projects:delete");
    expect(permissions["sessions:read"].defaultAllowed).toBe(true);
    expect(permissions["transcripts:read"].defaultAllowed).toBe(true);
    expect(permissions["docs:read"].defaultAllowed).toBe(true);
    expect(permissions["sessions:launch"].defaultAllowed).toBe(false);
  } finally {
    db.close();
  }
});
