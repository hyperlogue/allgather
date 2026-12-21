import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fixtureApiToken, fixtureLogin } from "../scripts/fixture-auth.ts";
import { startServer } from "../scripts/fixture-server.ts";
import { OWNER } from "../server/auth.ts";
import { sessionIdFor } from "../server/session-identity.ts";
import type { Project, ProjectGuide, Repository } from "../shared/contracts.ts";
import { redIcon } from "./fixtures/project-icons.ts";

const cli = resolve("cli/index.ts");

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "allgather-doc-cli-"));
  const running = await startServer({
    dataDir: join(root, "state"),
    port: 0,
    ownerUrl: "http://localhost:0",
    trashTtlDays: 7,
  });
  const home = join(root, "home"),
    capture = join(root, "capture");
  mkdirSync(home);
  mkdirSync(capture);
  writeFileSync(join(capture, "note.txt"), "first\nsecond\nthird\n");
  writeFileSync(
    join(capture, "long.txt"),
    Array.from({ length: 300 }, (_, index) => `Line ${index + 1}`).join("\n"),
  );
  writeFileSync(join(capture, "binary.bin"), Buffer.from([0, 255, 128, 10]));
  const png = join(root, "image.png");
  writeFileSync(png, Buffer.from(redIcon, "base64"));
  const env = {
    ALLGATHER_OPERATOR_KIND: "user",
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    ALLGATHER_CONFIG_DIR: join(home, "allgather"),
    ALLGATHER_URL: running.settings.ownerUrl,
    ALLGATHER_TOKEN: await fixtureApiToken(
      running.settings.ownerUrl,
      await fixtureLogin(join(root, "state"), running.settings.ownerUrl),
      ["admin", "docs:publish"],
    ),
  };
  const run = async (args: string[], agent: boolean, stdin?: string) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd: root,
      env: agent
        ? {
            ...env,
            ALLGATHER_OPERATOR_KIND: "agent",
            ALLGATHER_SESSION: "fixture-publisher",
            ALLGATHER_AGENT_TYPE: "fixture",
          }
        : env,
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [bytes, err, code] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const out = Buffer.from(bytes);
    return { out, err, code, json: () => JSON.parse(out.toString()) };
  };
  const invoke = (args: string[], stdin?: string) =>
    run(["doc", ...args], ["create", "publish"].includes(args[0]), stdin);
  const ok = async (...args: string[]) => {
    const result = await invoke(args);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    return result.json();
  };
  const project = (name: string, slug: string) =>
    running.workspace.execute(
      "projects_create",
      { name, slug, operation_key: slug },
      { kind: "owner", id: "owner", inlet: "browser", scopes: ["admin"] },
    ) as Project;
  return {
    root,
    project,
    capture,
    png,
    running,
    run,
    invoke,
    ok,
    close: async () => {
      await running.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const withHarness =
  (run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) => async () => {
    const h = await harness();
    try {
      await run(h);
    } finally {
      await h.close();
    }
  };

test(
  "the HTML example in doc create help publishes a shareable first version",
  withHarness(async ({ root, running, project, invoke, ok }) => {
    const tento = project("Tento", "TN");
    mkdirSync(join(root, "review"));
    writeFileSync(join(root, "review", "index.html"), "<h1>Ready for review</h1>");
    const help = await invoke(["create", "--help"]);
    const example = help.out
      .toString()
      .replaceAll("\\\n", "")
      .match(/allgather doc (create --kind html .*)/);
    if (!example) throw new Error("Missing HTML upload example");
    const created = await ok(...example[1].trim().split(/\s+/));
    expect(created.projectId).toBe(tento.id);
    expect(created.url).toBe(`${running.settings.ownerUrl}/?view=library&doc=${created.id}`);
    expect(created.publication.seq).toBe(1);
    expect(await ok("versions", created.id, "--json")).toMatchObject([{ seq: 1 }]);
    writeFileSync(join(root, "review", "index.html"), "<h1>Revised</h1>");
    const revised = await ok(
      "publish",
      created.id,
      "--root",
      "./review",
      "--expected-seq",
      "1",
      "--json",
    );
    expect(revised.seq).toBe(2);
    expect(revised.url).toBe(created.url);
  }),
);

test(
  "doc create selects one project by name or slug and reports only exact matches",
  withHarness(async ({ project, invoke, ok }) => {
    const first = project("Tento", "TEN");
    project("Tento Mobile", "MOBILE");
    const args = ["create", "--kind", "html", "--project"];
    expect((await ok(...args, "tEnTO")).projectId).toBe(first.id);
    expect((await ok(...args, "tEn")).projectId).toBe(first.id);
    const second = project("Ten", "SECOND");
    const ambiguous = await invoke([...args, "TEN", "--json"]);
    expect(ambiguous.code).toBe(1);
    expect(JSON.parse(ambiguous.err).error.details.matches).toEqual([
      { id: second.id, name: "Ten", slug: "SECOND" },
      { id: first.id, name: "Tento", slug: "TEN" },
    ]);
    const unknown = await invoke([...args, "Tent"]);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.err).error.code).toBe("project_not_found");
    expect((await ok("list", "--kind", "html")).items).toHaveLength(2);
    expect((await ok(...args, second.id)).projectId).toBe(second.id);
  }),
);

test(
  "project guide reads each active linked README once, including unsnapshotted changes",
  withHarness(async ({ root, project, running, run }) => {
    const web = project("Web", "WEB"),
      api = project("API", "API");
    const w = running.workspace;
    const repo = w.execute(
      "repositories_create",
      {
        operation_key: "add-repo",
        name: "Shared",
        project_id: web.id,
        upstream_url: "https://example.invalid/shared.git",
        url_aliases: ["https://mirror.invalid/shared.git"],
        path_prefixes: ["web"],
        sync_enabled: false,
      },
      OWNER,
    ) as Repository;
    w.execute(
      "repositories_attach",
      {
        operation_key: "link",
        repository_id: repo.id,
        project_id: api.id,
        path_prefixes: ["api"],
      },
      OWNER,
    );
    for (const args of [["init"], ["remote", "add", "origin", "git@mirror.invalid:shared.git"]])
      expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
    const doc_id = api.readme_doc_id;
    await w.dispatch(
      "docs_page_edit",
      {
        operation_key: "edit-readme",
        doc_id,
        expected_revision: 0,
        edits: [
          {
            op: "insert",
            after: null,
            block: { type: "paragraph", content: "See the release notes." },
          },
        ],
      },
      OWNER,
    );
    const result = await run(["project", "guide"], true);
    expect(result.err).toBe("");
    expect(result.out.toString()).toContain("See the release notes.");
    const guides = async () => {
      const response = await run(["project", "guide", "--json"], true);
      expect(response.err).toBe("");
      return response.json() as ProjectGuide[];
    };
    expect(await guides()).toMatchObject([
      { project_id: api.id, readme_doc_id: doc_id, revision: 1 },
      { project_id: web.id, readme_doc_id: web.readme_doc_id, revision: 0 },
    ]);
    w.execute(
      "projects_archive",
      { operation_key: "archive", project_id: web.id, expected_revision: web.revision },
      OWNER,
    );
    expect((await guides()).map((g) => g.project_id)).toEqual([api.id]);
  }),
  10000,
);

test(
  "doc CLI creates idempotently, filters, reads sources, downloads and rejects conflicts",
  withHarness(async ({ root, capture, running, invoke, ok }) => {
    const created = await ok(
      "create",
      "--kind",
      "files",
      "--root",
      capture,
      "--key",
      "create-review",
      "--meta",
      "topic=review",
      "--meta",
      "session=reviewer",
    );
    const id = created.id;
    expect(created.projectId).toBeNull();
    expect(created.publication.seq).toBe(1);
    expect(created.url).toBe(`${running.settings.ownerUrl}/?view=library&doc=${id}`);
    expect(
      (
        await ok(
          "create",
          "--kind",
          "files",
          "--root",
          capture,
          "--key",
          "create-review",
          "--meta",
          "topic=review",
          "--meta",
          "session=reviewer",
        )
      ).id,
    ).toBe(id);
    expect((await ok("versions", id, "--json")).length).toBe(1);
    expect(
      (await ok("list", "--meta", "topic=review")).items.map((v: { id: string }) => v.id),
    ).toEqual([id]);
    expect((await ok("list", "--meta", "topic=other")).items).toEqual([]);
    expect(
      (await ok("list", "--mine", "--session", "reviewer")).items.map((v: { id: string }) => v.id),
    ).toEqual([id]);
    expect(
      (await invoke(["search", "first", "--attention", "--type", "content", "--history", "all"]))
        .code,
    ).toBe(0);
    const fullSource = await ok("source", id, "--path", "long.txt");
    expect(fullSource.lines).toHaveLength(300);
    expect(fullSource.lines[299].text).toBe("Line 300");
    expect((await ok("source", id, "--path", "binary.bin")).kind).toBe("binary");
    expect((await ok("stat")).gc.ttlDays).toBe(7);
    expect((await ok("gc", "--ttl", "14d")).ttlDays).toBe(14);
    const download = await invoke(["download", id, "--path", "binary.bin"]);
    expect(download.code).toBe(0);
    expect(download.out).toEqual(Buffer.from([0, 255, 128, 10]));
    const saved = join(root, "saved.bin");
    await ok("download", id, "--path", "binary.bin", "--output", saved);
    expect((await invoke(["download", id, "--path", "note.txt", "--output", saved])).code).toBe(1);
    expect(readFileSync(saved)).toEqual(download.out);
    const empty = await ok("create", "--kind", "files");
    expect(await ok("versions", empty.id, "--json")).toEqual([]);
    const rejected = await invoke([
      "create",
      "--kind",
      "files",
      "--root",
      capture,
      "--typo",
      "value",
    ]);
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain("Unsupported --typo");
    const conflict = await invoke([
      "publish",
      id,
      "--root",
      capture,
      "--expected-seq",
      "0",
      "--key",
      "preserved",
    ]);
    expect(conflict.code).toBe(1);
    expect(conflict.err).toContain('"key":"preserved","expected_seq":0');
  }),
  20000,
);

test(
  "doc CLI threads, attaches, delivers, watches, reanchors, trashs and deletes",
  withHarness(async ({ root, capture, png, running, invoke, ok }) => {
    const created = await ok(
      "create",
      "--kind",
      "files",
      "--root",
      capture,
      "--key",
      "create-review",
      "--meta",
      "topic=review",
      "--meta",
      "session=reviewer",
    );
    const id = created.id;
    const thread = await ok(
      "thread-add",
      "--json",
      id,
      "--body",
      "Review this",
      "--file",
      "note.txt",
      "--version",
      "1",
      "--view",
      "source",
      "--line",
      "1-2",
      "--quote",
      "first",
      "--attach",
      png,
    );
    expect(thread.comments[0].attachments).toHaveLength(1);
    expect(thread.target.locator).toMatchObject({ start: 1, end: 2, quote: "first" });
    const images = join(root, "images");
    const history = await ok("comments", id, "--all", "--attachments-dir", images, "--json");
    const imageFile = Object.values(history.files)[0] as string;
    expect(running.workspace.docs?.detail(id).working).toBe(false);
    const agentHistory = await ok(
      "comments",
      id,
      "--all",
      "--attachments-dir",
      images,
      "--json",
      "--operator-kind",
      "agent",
      "--session",
      "fixture-publisher",
    );
    expect(agentHistory).toEqual(history);
    expect(running.workspace.docs?.detail(id).reviewActivity).toEqual([
      { sessionId: sessionIdFor("fixture-publisher"), threadIds: [thread.id] },
    ]);
    const image = await invoke(["image", id, "--image", thread.comments[0].attachments[0].id]);
    expect(image.out).toEqual(readFileSync(imageFile));
    writeFileSync(imageFile, "do not overwrite");
    expect((await invoke(["comments", id, "--attachments-dir", images])).code).toBe(1);
    expect(readFileSync(imageFile, "utf8")).toBe("do not overwrite");
    writeFileSync(imageFile, image.out);
    const pending = await ok("comments", id, "--json", "--no-ack");
    expect(pending.itemCount).toBeGreaterThan(0);
    const watching = invoke([
      "watch",
      id,
      "--timeout",
      "5",
      "--session",
      "reviewer",
      "--operator-kind",
      "agent",
    ]);
    for (let attempt = 0; attempt < 80; attempt++) {
      const watchers = await ok("watchers", id);
      if (
        watchers.some(
          (r: { actor: { sessionId: string } }) => r.actor.sessionId === sessionIdFor("reviewer"),
        )
      )
        break;
      await Bun.sleep(15);
    }
    await ok("submit", id, "--recipient", sessionIdFor("reviewer"));
    const delivered = await watching;
    expect(delivered.code).toBe(10);
    expect(delivered.out.toString()).toContain("Review this");
    expect((await ok("watchers", id)).length).toBeGreaterThan(0);
    expect((await ok("comments", id, "--json")).itemCount).toBe(0);
    expect((await invoke(["watch", id, "--timeout", "0.01"])).code).toBe(2);
    await ok("publish", id, "--root", capture, "--expected-seq", "1", "--key", "publish-next");
    const moved = await ok(
      "reanchor",
      "--json",
      thread.id,
      "--file",
      "note.txt",
      "--version",
      "2",
      "--view",
      "source",
      "--line",
      "2",
      "--key",
      "move",
    );
    expect(moved.results[0].revision).toBe(1);
    expect(
      (
        await invoke([
          "reanchor",
          thread.id,
          "--file",
          "note.txt",
          "--version",
          "2",
          "--view",
          "source",
          "--line",
          "3",
          "--expected-anchor",
          "0",
        ])
      ).code,
    ).toBe(1);
    const reply = await ok(
      "comment",
      "--json",
      thread.id,
      "--body",
      "Fixed",
      "--file",
      "note.txt",
      "--version",
      "2",
      "--view",
      "source",
      "--line",
      "3",
      "--quote",
      "third",
      "--key",
      "reply",
    );
    expect(reply.body).toBe("Fixed");
    expect((await ok("show", id)).threads[0].anchor.revision).toBe(2);
    const historical = await invoke([
      "comment",
      thread.id,
      "--body",
      "Historical",
      "--file",
      "note.txt",
      "--version",
      "1",
      "--view",
      "source",
    ]);
    expect(historical.out.toString()).toMatch(new RegExp(`^comment_[^ ]+ on ${thread.id}\\n$`));
    expect((await ok("show", id)).threads[0].anchor.revision).toBe(2);
    const batch = await invoke(
      ["reanchor", "--doc", id, "--version", "2", "--input", "-"],
      JSON.stringify([
        {
          threadId: thread.id,
          expectedAnchorRevision: 2,
          target: { kind: "source", path: "note.txt", versionSeq: 2, locator: null },
        },
      ]),
    );
    expect(batch.code).toBe(0);
    expect(batch.out.toString()).toBe(`${thread.id} anchor revision 3\n`);
    await ok("thread-edit", thread.id, "--body", "Updated", "--clear-attachments", "--json");
    expect((await ok("show", id)).threads[0].comments[0].attachments).toEqual([]);
    expect(
      (
        await invoke([
          "watch",
          id,
          "--timeout",
          "0.05",
          "--operator-kind",
          "agent",
          "--agent-type",
          "fixture",
        ])
      ).code,
    ).toBe(2);
    expect(
      running.workspace.one(
        "SELECT operator_id,operator_kind,session_id FROM audit_operations WHERE operation='doc_comments_ack' ORDER BY rowid DESC LIMIT 1",
      ),
    ).toBeNull();
    const pendingAfterRead = (await ok("comments", id, "--json")).itemCount;
    expect(pendingAfterRead).toBeGreaterThan(0);
    expect((await ok("comments", id, "--json")).itemCount).toBe(pendingAfterRead);
    const background = invoke(["watch", id, "--timeout", "5"]);
    let watcherId = "";
    for (let attempt = 0; attempt < 80 && !watcherId; attempt++) {
      const recipients: { session_id: string; label: string }[] = await ok("recipients", id);
      watcherId = recipients.find((r) => r.label.includes(" · pid "))?.session_id ?? "";
      if (!watcherId) await Bun.sleep(15);
    }
    await ok("submit", id, "--recipient", watcherId);
    expect((await background).code).toBe(10);
    expect(await ok("deliveries", id)).toContainEqual(
      expect.objectContaining({ session_id: watcherId, state: "acknowledged" }),
    );
    const trashed = await invoke(["trash", id]);
    expect(trashed.code).toBe(0);
    expect(trashed.out.toString()).toBe(`Trashed ${id} · notification queued\n`);
    expect((await invoke(["watch", id, "--timeout", "0.001"])).code).toBe(0);
    expect((await ok("restore", id, "--json")).event.event).toBe("restored");
    expect((await invoke(["thread-delete", thread.id])).out.toString()).toBe(
      `Deleted ${thread.id}\n`,
    );
    expect((await ok("show", id)).threads).toEqual([]);
  }),
  20000,
);

test(
  "doc CLI covers diff, HTML and media targets, agent sessions, stdin and guides",
  withHarness(async ({ capture, png, invoke, ok }) => {
    const patchText =
      "diff --git a/note.txt b/note.txt\n--- a/note.txt\n+++ b/note.txt\n@@ -1 +1 @@\n-old\n+new\n";
    const diff = await invoke(["create", "--kind", "diff", "--patch", "-"], patchText);
    expect(diff.code).toBe(0);
    expect((await invoke(["patch", diff.json().id])).out.toString()).toBe(patchText);
    await ok(
      "thread-add",
      "--json",
      diff.json().id,
      "--body",
      "New line",
      "--file",
      "note.txt",
      "--version",
      "1",
      "--view",
      "diff",
      "--line",
      "1",
      "--quote",
      "new",
      "--side",
      "new",
    );
    writeFileSync(join(capture, "index.html"), '<h1 id="heading">Review</h1><img src="image.png">');
    writeFileSync(join(capture, "image.png"), Buffer.from(redIcon, "base64"));
    const html = await ok("create", "--kind", "html", "--root", capture);
    await ok(
      "thread-add",
      "--json",
      html.id,
      "--body",
      "Heading",
      "--file",
      "index.html",
      "--version",
      "1",
      "--view",
      "rendered",
      "--selector",
      "#heading",
      "--quote",
      "Review",
      "--route",
      "#review",
    );
    const mediaDoc = await ok(
      "create",
      "--kind",
      "files",
      "--root",
      capture,
      "--path",
      "image.png",
    );
    const media = await ok(
      "thread-add",
      "--json",
      mediaDoc.id,
      "--body",
      "Image",
      "--target",
      JSON.stringify({
        kind: "media",
        versionSeq: 1,
        path: "image.png",
        locator: { time: null, box: { x: 0, y: 0, width: 1, height: 1 } },
      }),
      "--frame",
      png,
    );
    expect(media.target.locator.frame.mediaType).toBe("image/png");
    const edit = await ok("comment-edit", media.comments[0].id, "--attach", png, "--json");
    expect(edit.attachments).toHaveLength(1);
    expect(
      (await ok("comment-edit", media.comments[0].id, "--clear-attachments", "--json")).attachments,
    ).toEqual([]);
    const mine = await ok(
      "create",
      "--kind",
      "files",
      "--operator-kind",
      "agent",
      "--session",
      "new-reviewer",
    );
    expect(
      (await ok("list", "--mine", "--session", "new-reviewer")).items.map(
        (v: { id: string }) => v.id,
      ),
    ).toEqual([mine.id]);
    const stdinCreate = await invoke(
      ["create", "--kind", "files", "--title", "-"],
      "Title from stdin",
    );
    expect(stdinCreate.code).toBe(0);
    expect(stdinCreate.json().title).toBe("Title from stdin");
    const stdinPublish = await invoke(
      ["publish", stdinCreate.json().id, "--root", capture, "--summary", "-"],
      "Summary from stdin",
    );
    expect(stdinPublish.code).toBe(0);
    expect(stdinPublish.json().summary).toBe("Summary from stdin");
    for (const topic of ["files", "html", "diff"])
      expect((await invoke(["guide", topic])).code).toBe(0);
    const keepAndPurgeSource = async (id: string) => {
      const { replacementId } = await ok("keep-latest", id, "--expected-seq", "1", "--json");
      expect(replacementId).not.toBe(id);
      expect((await ok("show", id)).state).toBe("trashed");
      await ok("delete", id, "--json");
      expect(await ok("versions", replacementId, "--json")).toHaveLength(1);
      return replacementId;
    };
    const keptDiff = await keepAndPurgeSource(diff.json().id);
    expect((await invoke(["patch", keptDiff])).out.toString()).toBe(patchText);
    const keptHtml = await keepAndPurgeSource(html.id);
    for (const path of ["index.html", "image.png"]) {
      const downloaded = await invoke(["download", keptHtml, "--path", path]);
      expect(downloaded.code).toBe(0);
      expect(downloaded.out).toEqual(readFileSync(join(capture, path)));
    }
  }),
  20000,
);

test(
  "document CLI snapshots a Page and keeps its working edits in an independent document",
  withHarness(async ({ invoke, ok }) => {
    const { id } = await ok("create", "--kind", "page", "--operator-kind", "user");
    const initial = await ok("page", id);
    const update = async (revision: number, content: string) => {
      const r = await invoke(
        ["page-edit", id, "--revision", String(revision), "--input", "-"],
        JSON.stringify([{ op: "update", id: initial.blocks[0].id, block: { content } }]),
      );
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      return r.json().revision as number;
    };
    const saved = await update(initial.revision, "Signed off");
    await ok("snapshot", id, "--revision", String(saved), "--label", "Sign-off");
    const current = await update(saved, "Next draft");
    const { replacementId } = await ok(
      "keep-latest",
      id,
      "--expected-seq",
      "1",
      "--revision",
      String(current),
      "--snapshot-current",
      "--json",
    );
    expect((await ok("page", id, "--version", "1")).blocks[0].content[0].text).toBe("Signed off");
    await ok("delete", id, "--json");
    expect(await ok("versions", replacementId, "--json")).toHaveLength(1);
    expect((await ok("page", replacementId, "--version", "1")).blocks[0].content[0].text).toBe(
      "Next draft",
    );
  }),
  20000,
);

test(
  "doc CLI reuses an open owner review across publications",
  withHarness(async ({ capture, running, run, invoke, ok }) => {
    const watchers = (taskId: string) =>
      running.workspace
        .all<{ session_id: string }>("SELECT session_id FROM task_watchers WHERE task_id=?", taskId)
        .map((w) => w.session_id);
    expect(
      (await invoke(["create", "--kind", "files", "--title", "Plan", "--summary", "Plan"])).err,
    ).toContain("Publication flags require capture flags");
    const created = await ok(
      "create",
      "--kind",
      "files",
      "--title",
      "Plan",
      "--root",
      capture,
      "--summary",
      "Check the rollout order",
      "--request-review",
      "--key",
      "review-create",
    );
    const first = created.publication.review;
    expect(first).toMatchObject({
      title: "Review Plan",
      body: "Check the rollout order",
      labels: ["review"],
      assignee: { kind: "owner", id: "owner" },
    });
    expect(running.workspace.graph.relations(first.id)).toMatchObject([
      { type: "references", target_id: created.id },
    ]);
    const retried = await ok(
      "create",
      "--kind",
      "files",
      "--title",
      "Plan",
      "--root",
      capture,
      "--summary",
      "Check the rollout order",
      "--request-review",
      "--key",
      "review-create",
    );
    expect(retried.publication.review.id).toBe(first.id);
    expect(watchers(first.id)).toEqual([sessionIdFor("fixture-publisher")]);
    const published = await ok(
      "publish",
      created.id,
      "--root",
      capture,
      "--expected-seq",
      "1",
      "--summary",
      "Also check the timing",
      "--request-review",
    );
    expect(published.seq).toBe(2);
    expect(published.review.id).toBe(first.id);
    expect(watchers(first.id)).toEqual([sessionIdFor("fixture-publisher")]);
    expect(
      running.workspace.all("SELECT body FROM task_comments WHERE task_id=?", first.id),
    ).toEqual([{ body: "Also check the timing" }]);
    const detail = await ok("show", created.id, "--json");
    expect(detail.ownerReviews).toEqual([{ taskId: first.id, docId: created.id }]);
    const plain = await ok("publish", created.id, "--root", capture, "--expected-seq", "2");
    expect(plain.review).toBeUndefined();
    const owner = {
      kind: "owner",
      id: "owner",
      inlet: "browser",
      scopes: ["admin"],
    } as const;
    await running.workspace.execute(
      "tasks_resolve",
      {
        task_id: first.id,
        expected_revision: running.workspace.task(first.id).revision,
        operation_key: "approve-review",
        approve_doc_id: created.id,
        comment: "Approved the plan.",
      },
      owner,
    );
    const updates = await run(["task", "updates", first.id], true);
    expect(updates.err).toBe("");
    expect(updates.json().items).toMatchObject([
      {
        task_id: first.id,
        status: "completed",
        comments: [{ body: "Approved the plan." }],
      },
    ]);
    const next = await ok("publish", created.id, "--root", capture, "--request-review");
    expect(next.review.id).not.toBe(first.id);
    const sessionless = await run(
      ["task", "create", "--title", "Recheck", "--review-version", `${created.id}@1`],
      false,
    );
    expect(sessionless.err).toBe("");
    expect(watchers(sessionless.json().id)).toEqual([]);
    expect(running.workspace.graph.relations(sessionless.json().id)).toMatchObject([
      { type: "references", target_id: created.id },
    ]);
  }),
  20000,
);

test(
  "doc CLI requests a review of a live Page without a snapshot",
  withHarness(async ({ ok, run }) => {
    const page = await ok(
      "create",
      "--kind",
      "page",
      "--title",
      "Draft",
      "--request-review",
      "--summary",
      "Check wording",
    );
    expect(page.review).toMatchObject({ title: "Review Draft", body: "Check wording" });
    const task = await run(
      [
        "task",
        "create",
        "--title",
        "Second opinion",
        "--assignee",
        "owner",
        "--review-doc",
        page.id,
      ],
      false,
    );
    expect(task.err).toBe("");
    const detail = await ok("show", page.id, "--json");
    expect(detail.versions).toEqual([]);
    expect(detail.ownerReviews).toHaveLength(2);
    expect(detail.ownerReviews).toContainEqual({ taskId: page.review.id, docId: page.id });
    expect(detail.ownerReviews).toContainEqual({ taskId: task.json().id, docId: page.id });
  }),
  20000,
);
