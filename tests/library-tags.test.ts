import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact } from "../shared/artifacts.ts";
import type { Operation, Page, Principal } from "../shared/contracts.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";

test("tag branches count visible documents once and use literal segment and prefix filters", async () => {
  const root = mkdtempSync(join(tmpdir(), "library-tags-"));
  const db = openDatabase(":memory:"),
    w = new Workspace(db, () => new Date(), undefined, {
      dataDir: root,
    });
  const owner: Principal = { kind: "owner", id: "owner", inlet: "browser", scopes: ["admin"] };
  const call = <T>(op: Operation, args: Record<string, unknown>) =>
    withFixturePublisher(
      w,
      op,
      {
        ...(op === "docs_tags" || op === "docs_list" ? {} : { operation_key: crypto.randomUUID() }),
        ...args,
      },
      owner,
    ) as Promise<T>;
  try {
    const a = await call<Artifact>("docs_create", {
      kind: "diff",
      tags: ["Plan/202203", "plan/202203/Week", "plan/A_%"],
    });
    await call("docs_create", { kind: "diff", tags: ["planet"] });
    const c = await call<Artifact>("docs_create", { kind: "files" });
    expect(await call<{ name: string; count: number }[]>("docs_tags", {})).toEqual([
      { name: "Plan", count: 1 },
      { name: "planet", count: 1 },
    ]);
    expect(
      (await call<Page<Artifact>>("docs_list", { tag: "PLAN" })).items.map((x) => x.id),
    ).toEqual([a.id]);
    expect((await call<Page<Artifact>>("docs_list", { tag_prefix: "plan/a_%" })).total).toBe(1);
    expect((await call<Page<Artifact>>("docs_list", { untagged: true })).items[0].id).toBe(c.id);
    await call("docs_tag", { artifact_id: c.id, tag: "PLAN/202203", assigned: true });
    expect(await call<{ name: string; count: number }[]>("docs_tags", { branch: "plan" })).toEqual([
      { name: "Plan/202203", count: 2 },
      { name: "plan/A_%", count: 1 },
    ]);
    await call("docs_trash", { artifact_id: c.id });
    expect((await call<{ count: number }[]>("docs_tags", { branch: "plan" }))[0].count).toBe(1);
    await expect(
      call("docs_tag", { artifact_id: c.id, tag: "other", assigned: true }),
    ).rejects.toThrow("trashed");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
