import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadPool } from "../server/read-pool.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import { fixtureAgent, fixtureOwner } from "./fixtures/tower-controls.ts";

test("database readers honor current grants, revocation, cancellation and shutdown", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-reader-"));
  const db = openDatabase(join(dataDir, "allgather.sqlite"));
  const reads = new ReadPool({ dataDir, managedSessions: false, trashTtlDays: 30 });
  try {
    const w = new Workspace(db, undefined, undefined, { reads });
    const owner = fixtureOwner(w),
      agent = await fixtureAgent(w);
    const list = () => w.dispatch("projects_list", {}, agent);
    expect(await list()).toHaveLength(1);
    w.run(
      "UPDATE oauth_grants SET resources=json_set(resources,'$.project_ids',json('[]')) WHERE id=?",
      agent.grant_id ?? "",
    );
    expect(await list()).toEqual([]);
    expect(await w.dispatch("projects_list", {}, owner)).toHaveLength(1);
    await rejects(w.dispatch("projects_get", {}, owner), {
      code: "invalid_input",
      status: 400,
    });
    await rejects(w.dispatch("projects_list", {}, owner, { signal: AbortSignal.abort() }), {
      code: "cancelled",
    });
    w.run("UPDATE oauth_tokens SET revoked=1");
    await rejects(list(), { code: "unauthorized" });
    w.run("DELETE FROM sessions");
    await rejects(w.dispatch("projects_list", {}, owner), {
      code: "unauthorized",
    });
    reads.close();
    await rejects(list(), { code: "unavailable" });
  } finally {
    reads.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
