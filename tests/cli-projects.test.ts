import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "../cli/client.ts";
import { main } from "../cli/index.ts";
import { operations } from "../shared/contracts.ts";

test("project CLI filters lists, previews deletion and guards lifecycle changes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "allgather-cli-projects-"));
  const previous = process.env.ALLGATHER_CONFIG_DIR;
  process.env.ALLGATHER_CONFIG_DIR = directory;
  const print = spyOn(console, "log").mockImplementation(() => {});
  const call = spyOn(Client.prototype, "call").mockResolvedValue({ revision: 7 });
  const project = (...args: string[]) =>
    main(["project", ...args, "--url", "https://example.invalid", "--operator-kind", "user"]);
  try {
    await project("list", "--state", "archived");
    await project("archive", "prj_one", "--key", "archive-once");
    await project("restore", "prj_one", "--expected-revision", "5");
    await project("delete-preview", "prj_one");
    await expect(project("delete", "prj_one")).rejects.toThrow("--confirm-slug");
    await expect(project("delete", "prj_one", "--confirm-slug", "ONE")).rejects.toThrow(
      "--preview-token",
    );
    await project(
      "delete",
      "prj_one",
      "--confirm-slug",
      "ONE",
      "--preview-token",
      "a".repeat(64),
      "--expected-revision",
      "8",
    );
    const id = { project_id: "prj_one" };
    expect(call.mock.calls).toMatchObject([
      ["projects_list", { state: "archived" }],
      ["projects_get", id],
      ["projects_archive", { ...id, operation_key: "archive-once", expected_revision: 7 }],
      ["projects_restore", { ...id, expected_revision: 5 }],
      ["projects_delete_preview", id],
      [
        "projects_delete",
        {
          ...id,
          expected_revision: 8,
          confirm_slug: "ONE",
          preview_token: "a".repeat(64),
        },
      ],
    ]);
    for (const [name, input] of call.mock.calls) operations[name].schema.parse(input);
  } finally {
    call.mockRestore();
    print.mockRestore();
    if (previous === undefined) delete process.env.ALLGATHER_CONFIG_DIR;
    else process.env.ALLGATHER_CONFIG_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
