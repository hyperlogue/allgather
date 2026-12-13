import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

test("an operation over the threshold logs its name, duration and caller kind without its input", () => {
  const db = openDatabase(":memory:"),
    logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const slow = new Workspace(db, undefined, undefined, { slowOperationMs: 0 }),
      owner = fixtureOwner(slow);
    slow.execute(
      "projects_create",
      { operation_key: randomUUID(), name: "Confidential plan" },
      owner,
    );
    expect(() => slow.execute("projects_get", { project_id: "missing" }, owner)).toThrow();
    const lines = logged.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toEqual([
      {
        event: "slow_operation",
        operation: "projects_create",
        duration_ms: expect.any(Number),
        principal_kind: "owner",
        inlet: "browser",
        ok: true,
      },
      {
        event: "slow_operation",
        operation: "projects_get",
        duration_ms: expect.any(Number),
        principal_kind: "owner",
        inlet: "browser",
        ok: false,
      },
    ]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("Confidential");

    logged.mockClear();
    new Workspace(db).execute("projects_list", {}, owner);
    expect(logged).not.toHaveBeenCalled();
  } finally {
    logged.mockRestore();
    db.close();
  }
});
