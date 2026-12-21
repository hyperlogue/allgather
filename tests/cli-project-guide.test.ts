import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import type { ProjectGuide } from "../shared/contracts.ts";

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "allgather-project-guide-"));
  const cwd = join(root, "checkout", "app");
  mkdirSync(cwd, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    ALLGATHER_CONFIG_DIR: join(root, "client"),
    ALLGATHER_OPERATOR_KIND: "user",
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: join(root, "checkout"), env });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  const run = async (origin: string, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", resolve("cli/index.ts"), ...args], {
      cwd,
      env: { ...env, ALLGATHER_URL: origin, ALLGATHER_TOKEN: "fixture" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  };
  return { git, run, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("project guide sends distinct credential-free fetch URLs and prints every README", async () => {
  const f = checkout();
  const editor = ServerBlockNoteEditor.create();
  const link = { type: "link" as const, href: "/doc_plan", content: "Plan" };
  const projects: ProjectGuide[] = [
    {
      project_id: "prj_web",
      slug: "WEB",
      name: "Web",
      readme_doc_id: "doc_web",
      revision: 7,
      blocks: editor.yDocToBlocks(
        editor.blocksToYDoc([
          { type: "heading", props: { level: 2 }, content: "Start here" },
          {
            type: "bulletListItem",
            content: ["Read ", link],
            children: [{ type: "checkListItem", props: { checked: true }, content: "Install" }],
          },
          { type: "codeBlock", props: { language: "sh" }, content: "bun test" },
          {
            type: "table",
            content: { type: "tableContent", rows: [{ cells: ["Scope", [link]] }] },
          },
        ]),
      ),
    },
    {
      project_id: "prj_api",
      slug: "API",
      name: "Service",
      readme_doc_id: "doc_api",
      revision: 0,
      blocks: editor.yDocToBlocks(editor.blocksToYDoc([{ type: "paragraph" }])),
    },
  ];
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ path: new URL(request.url).pathname, body: await request.json() });
      return Response.json({ result: projects });
    },
  });
  try {
    f.git("init");
    f.git("remote", "add", "origin", "https://secret:secret@example.invalid/web.git?secret#secret");
    f.git("remote", "set-url", "--add", "origin", "secret@example.invalid:api.git");
    f.git("remote", "add", "mirror", "ssh://secret@example.invalid/mirror");
    f.git("remote", "add", "duplicate", "https://example.invalid/web.git");
    f.git("remote", "add", "local", "/tmp/secret");
    f.git("remote", "set-url", "--push", "origin", "https://example.invalid/secret");
    const origin = server.url.origin;
    const text = await f.run(origin, "project", "guide");
    expect(text.stderr).toBe("");
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("Web (WEB) · prj_web");
    expect(text.stdout).toContain(`${origin}/?view=library&doc=doc_web`);
    expect(text.stdout).toContain("## Start here\n- Read [Plan](/doc_plan)\n  - [x] Install");
    expect(text.stdout).toContain("```sh\nbun test\n```");
    expect(text.stdout).toContain("Scope | [Plan](/doc_plan)");
    expect(text.stdout).toContain("Service (API) · prj_api");
    expect(text.stdout).toContain("(Empty README)");
    expect(text.stdout).not.toContain("secret");
    const json = await f.run(origin, "project", "guide", "--json");
    expect(JSON.parse(json.stdout)).toEqual(JSON.parse(JSON.stringify(projects)));
    expect(requests).toHaveLength(2);
    for (const request of requests)
      expect(request).toMatchObject({
        path: "/api/operations/projects_guide",
        body: {
          remote_urls: [
            "https://example.invalid/web.git",
            "ssh://example.invalid/mirror",
            "ssh://example.invalid/api.git",
          ],
        },
      });
    expect(JSON.stringify(requests)).not.toContain("secret");
    projects.length = 0;
    expect((await f.run(origin, "project", "guide")).stdout).toContain("No linked project");
  } finally {
    await server.stop(true);
    f.close();
  }
});

test("the offline guide points to project guide and checkouts without fetch URLs stay offline", async () => {
  const f = checkout();
  const run = (...args: string[]) => f.run("https://example.invalid", ...args);
  try {
    expect((await run("guide")).stdout).toContain("allgather project guide");
    const outside = await run("project", "guide");
    expect(outside.code).toBe(1);
    expect(outside.stderr).toContain("inside a Git checkout");
    f.git("init");
    f.git("remote", "add", "origin", "file:///tmp/secret");
    expect((await run("project", "guide")).stdout).toContain("no supported Git fetch URLs");
    expect((await run("project", "guide", "--json")).stdout.trim()).toBe("[]");
  } finally {
    f.close();
  }
});
