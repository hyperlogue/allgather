import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureApiToken } from "../scripts/fixture-auth.ts";
import { fixtureBrowserCookie } from "../scripts/fixture-passkey.ts";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { CliPairings } from "../server/cli-pairing.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Operation, Principal } from "../shared/contracts.ts";
import type { ResourceGrants } from "../shared/resource-grants.ts";
import { withFixturePublisher } from "./fixtures/document-publisher.ts";
import { fullControls } from "./fixtures/tower-controls.ts";

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "allgather-grants-")),
    db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir: root }),
    auth = new Auth(db, "https://owner.example");
  const app = createApp(w, auth, new Updates(), {
    backup: () =>
      new ReadableStream({
        start(c) {
          c.close();
        },
      }),
  });
  const cookie = fixtureBrowserCookie(db);
  const owner = auth.principal(new Request(auth.baseUrl, { headers: { cookie } }))!;
  let n = 0;
  const call = (name: Operation, input: Record<string, unknown> = {}, p = owner) =>
    withFixturePublisher(w, name, input, p) as Promise<any>;
  const write = (name: Operation, input: Record<string, unknown> = {}, p = owner) =>
    call(name, { operation_key: `op-${++n}`, ...input }, p);
  const a = await write("projects_create", { name: "A" }),
    b = await write("projects_create", { name: "B" });
  const ta = await write("tasks_create", {
    project_id: a.id,
    title: "Visible work",
    labels: ["visible"],
  });
  const tb = await write("tasks_create", {
    project_id: b.id,
    title: "Private work",
    labels: ["private"],
  });
  const machines = await Promise.all([
    write("machines_create", { name: "First" }),
    write("machines_create", { name: "Second" }),
  ]);
  for (const m of machines)
    w.run(
      "UPDATE machines SET connected=1,capabilities=?,harnesses=?,harness_controls=? WHERE id=?",
      JSON.stringify(["acp-proxy.v1", "command-receipts.v1", "session-stream.v1"]),
      '["fixture"]',
      JSON.stringify({ fixture: fullControls() }),
      m.id,
    );
  const agent = async (resources: ResourceGrants, scopes = ["admin"]) => {
    const token = await fixtureApiToken(
      auth.baseUrl,
      cookie,
      scopes,
      (r) => app.fetch(r),
      resources,
    );
    const p = auth.principal(
      new Request(auth.baseUrl, { headers: { authorization: `Bearer ${token}` } }),
    )!;
    const request = (path: string, body?: unknown) =>
      app.fetch(
        new Request(auth.baseUrl + path, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return { p, request, token };
  };
  return {
    w,
    auth,
    app,
    owner,
    cookie,
    call,
    write,
    a,
    b,
    ta,
    tb,
    machines,
    agent,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("project restrictions apply before pagination, labels, graph context and writes even with admin scope", async () => {
  const f = await setup();
  try {
    const { p } = await f.agent({ project_ids: [f.a.id], machine_ids: [], unassigned: false });
    const list = await f.call("tasks_search", { limit: 1 }, p);
    expect(list.total).toBe(1);
    expect(list.items[0].id).toBe(f.ta.id);
    expect(list.next_cursor).toBeNull();
    expect(await f.call("tasks_labels", {}, p)).toEqual([{ name: "visible", count: 1 }]);
    expect((await f.call("projects_list", {}, p)).map((p: any) => p.id)).toEqual([f.a.id]);
    await expect(f.call("tasks_get", { task_id: f.tb.id }, p)).rejects.toMatchObject({
      code: "resource_not_granted",
    });
    await expect(
      f.write(
        "tasks_update",
        { task_id: f.tb.id, expected_revision: f.tb.revision, title: "Changed" },
        p,
      ),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    expect(f.w.task(f.tb.id).title).toBe("Private work");
    await f.write("tasks_block", {
      waiting_on: "task",
      body: "Required work",
      task_id: f.ta.id,
      waiting_on_task_id: f.tb.id,
      expected_revision: f.ta.revision,
    });
    const context = await f.call("tasks_context", { task_id: f.ta.id }, p);
    expect(context.task.blocked).toBe(true);
    expect(context.dependencies).toEqual([]);
    expect(JSON.stringify(context)).not.toContain(f.tb.id);
    expect(JSON.stringify(context)).not.toContain("Private work");
    await f.write("links_add", { source_id: f.ta.id, target_id: f.tb.id, type: "relates_to" });
    expect((await f.call("links_context", { entity_id: f.ta.id }, p)).relations.total).toBe(0);
    await expect(
      f.write("links_add", { source_id: f.ta.id, target_id: f.tb.id, type: "relates_to" }, p),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    await expect(
      f.call(
        "tasks_get",
        { task_id: f.ta.id },
        { id: "missing-grant", kind: "client", scopes: ["tasks:read"] },
      ),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
  } finally {
    f.close();
  }
});

test("machine grants alone gate sessions and are rechecked before command dispatch", async () => {
  const f = await setup();
  try {
    const permitted = await f.write("session_launch", {
      project_id: f.a.id,
      machine_id: f.machines[0].id,
      harness: "fixture",
      cwd: "/work/a",
    });
    const otherMachine = await f.write("session_launch", {
      project_id: f.a.id,
      machine_id: f.machines[1].id,
      harness: "fixture",
      cwd: "/work/a",
    });
    const otherProject = await f.write("session_launch", {
      project_id: f.b.id,
      machine_id: f.machines[0].id,
      harness: "fixture",
      cwd: "/work/b",
    });
    const unassigned = await f.write("sessions_declare", { target_session_id: "external" });
    const grant = { project_ids: [f.a.id], machine_ids: [f.machines[0].id], unassigned: false };
    const { p } = await f.agent(grant);
    const list = await f.call("sessions_search", {}, p);
    expect(list.items.map((s: any) => s.id).sort()).toEqual(
      [permitted.session.id, otherProject.session.id, unassigned.id].sort(),
    );
    await expect(
      f.call("sessions_get", { target_session_id: otherMachine.session.id }, p),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    expect((await f.call("machines_list", {}, p)).map((m: any) => m.id)).toEqual([
      f.machines[0].id,
    ]);
    await expect(
      f.write(
        "session_launch",
        { project_id: f.a.id, machine_id: f.machines[1].id, harness: "fixture", cwd: "/work/a" },
        p,
      ),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    const launched = await f.write(
      "session_launch",
      { task_id: f.ta.id, machine_id: f.machines[0].id, harness: "fixture", cwd: "/work/a" },
      p,
    );
    expect(launched.session.project_ids).toEqual([f.a.id]);
    expect(f.w.executions.managed.authority(launched.command.id)).not.toBeNull();
    f.w.run("UPDATE oauth_grants SET revoked=1 WHERE id=?", p.grant_id!);
    expect(f.w.executions.managed.authority(launched.command.id)).toBeNull();
  } finally {
    f.close();
  }
});

test("document project selection respects grants, ID precedence and retries", async () => {
  const f = await setup();
  try {
    const { p } = await f.agent({ project_ids: [f.a.id], machine_ids: [], unassigned: false });
    const create = (project_id?: string, principal = p) =>
      f.write("docs_create", { kind: "page", project_id }, principal);
    const input = { kind: "page", project_id: "a", operation_key: "stable" };
    const first = await f.write("docs_create", input, p);
    const owned = await f.write("docs_create", input);
    expect(first.projectId).toBe(f.a.id);
    await expect(create()).rejects.toMatchObject({ code: "resource_not_granted" });
    await expect(create(f.b.id)).rejects.toMatchObject({ code: "resource_not_granted" });
    await expect(create("b")).rejects.toMatchObject({ code: "project_not_found" });
    const other = await f.write("projects_create", { name: "a", slug: "OTHER" });
    expect((await create("a")).projectId).toBe(f.a.id);
    await expect(create("a", f.owner)).rejects.toMatchObject({
      code: "ambiguous_project",
      details: { matches: [{ id: f.a.id }, { id: other.id }] },
    });
    expect(await f.write("docs_create", input)).toEqual(owned);
    await f.write("projects_create", { name: f.a.id });
    expect((await create(f.a.id, f.owner)).projectId).toBe(f.a.id);
    expect(await f.write("docs_create", input, p)).toEqual(first);
    const restricted = {
      ...p,
      grant_id: undefined,
      resources: { project_ids: [other.id], machine_ids: [], unassigned: false },
    };
    await expect(f.write("docs_create", input, restricted)).rejects.toMatchObject({
      code: "resource_not_granted",
    });
  } finally {
    f.close();
  }
});

test("doc search and raw HTTP reads cannot escape resource grants or concurrent request contexts", async () => {
  const f = await setup();
  try {
    const docs = [];
    for (const project of [f.a.id, f.b.id, null]) {
      const doc = await f.write("docs_create", {
        kind: "html",
        title: project === f.a.id ? "Shared visible" : "Shared private",
        project_id: project,
      });
      await f.write("docs_publish", {
        doc_id: doc.id,
        expected_seq: 0,
        content: {
          kind: "html",
          files: [
            {
              path: "index.html",
              mediaType: "text/html",
              base64: Buffer.from("<p>Shared content</p>").toString("base64"),
            },
          ],
        },
      });
      docs.push(doc);
    }
    const first = await f.agent({ project_ids: [f.a.id], machine_ids: [], unassigned: false });
    const second = await f.agent({ project_ids: [f.b.id], machine_ids: [], unassigned: false });
    const [left, right] = await Promise.all([
      f.call("docs_search", { query: "Shared", limit: 1 }, first.p),
      f.call("docs_search", { query: "Shared", limit: 1 }, second.p),
    ]);
    expect(JSON.stringify(left)).not.toContain(docs[1].id);
    expect(JSON.stringify(right)).not.toContain(docs[0].id);
    const list = await f.call("docs_list", { limit: 1 }, first.p);
    expect(list.total).toBe(2);
    expect(list.items[0].id).toBe(docs[0].id);
    expect((await first.request(`/api/docs/${docs[1].id}`)).status).toBe(403);
    expect(
      (await first.request(`/api/docs/${docs[1].id}/versions/1/source?path=index.html`)).status,
    ).toBe(403);
    expect((await first.request(`/api/docs/${docs[0].id}`)).status).toBe(200);
    expect((await first.request("/api/backup")).status).toBe(403);
    expect((await first.request("/api/clients")).status).toBe(403);
    expect((await first.request("/api/tower/credentials")).status).toBe(403);
    expect((await first.request("/api/cli/pairings")).status).toBe(403);
    expect((await first.request("/api/library-summary")).status).toBe(403);
    const reader = { ...first.p, scopes: ["docs:read"] } as Principal;
    await expect(
      f.write("docs_edit", { doc_id: docs[0].id, input: { title: "No" } }, reader),
    ).rejects.toMatchObject({ code: "forbidden" });
  } finally {
    f.close();
  }
});

test("a shared repository requires every project grant even when path attribution selects just one", async () => {
  const f = await setup();
  try {
    const repo = await f.write("repositories_create", {
      name: "Shared",
      project_id: f.a.id,
      upstream_url: "https://git.example/shared.git",
      sync_enabled: false,
      path_prefixes: ["a"],
    });
    await f.write("repositories_attach", {
      repository_id: repo.id,
      project_id: f.b.id,
      path_prefixes: ["b"],
    });
    const at = new Date().toISOString(),
      hash = "1".repeat(40);
    f.w.run(
      "INSERT INTO commits(repository_id,id,parents,message,authored_at,committed_at,files,verified_upstream,files_complete) VALUES(?,?,'[]','Private shared message',?,?,?,1,1)",
      repo.id,
      hash,
      at,
      at,
      JSON.stringify([{ path: "a/main.ts", status: "M" }]),
    );
    const { p } = await f.agent({ project_ids: [f.a.id], machine_ids: [], unassigned: false });
    expect(await f.call("repositories_list", {}, p)).toEqual([]);
    const checkout = { remote_urls: ["ssh://git.example/shared"] };
    expect(await f.call("projects_guide", checkout, p)).toEqual([]);
    expect((await f.call("history_search", {}, p)).total).toBe(0);
    await expect(
      f.call("history_get_commit", { repository_id: repo.id, commit_id: hash }, p),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    await expect(
      f.call("repositories_match_projects", { repository_id: repo.id, paths: ["a/main.ts"] }, p),
    ).rejects.toMatchObject({ code: "resource_not_granted" });
    const { p: both } = await f.agent({
      project_ids: [f.a.id, f.b.id],
      machine_ids: [],
      unassigned: false,
    });
    expect((await f.call("repositories_list", {}, both)).map((r: any) => r.id)).toEqual([repo.id]);
    expect(await f.call("projects_guide", checkout, both)).toMatchObject([
      { project_id: f.a.id, readme_doc_id: f.a.readme_doc_id },
      { project_id: f.b.id, readme_doc_id: f.b.readme_doc_id },
    ]);
    for (const scopes of [
      ["projects:read", "repositories:read"],
      ["projects:read", "docs:read"],
    ] as const)
      await expect(f.call("projects_guide", checkout, { ...both, scopes })).rejects.toMatchObject({
        code: "forbidden",
      });
    expect((await f.call("history_search", {}, both)).total).toBe(1);
  } finally {
    f.close();
  }
});

test("refresh retains the exact grant and explicit token revocation retires pending command authority", async () => {
  const f = await setup();
  try {
    const resources = { project_ids: [f.a.id], machine_ids: [f.machines[0].id], unassigned: false };
    const pairings = new CliPairings(f.w.db, f.auth);
    const owner = f.auth.principal(new Request(f.auth.baseUrl, { headers: { cookie: f.cookie } }))!;
    const opened = pairings.open(
      {
        name: "Scoped CLI",
        scopes: ["sessions:launch"],
        resource_grants: resources,
        permission_modes: {},
      },
      owner,
    );
    const tokens = pairings.claim({
      pairing_code: opened.pairing_code,
      request_id: randomBytes(32).toString("base64url"),
    });
    pairings.confirm(opened.pairing_id, tokens.access_token);
    const client = { client_id: tokens.client_id };
    const tokenRequest = new Request(f.auth.baseUrl + "/oauth/token", { method: "POST" });
    const principal = (token: unknown) =>
      f.auth.principal(
        new Request(f.auth.baseUrl, { headers: { authorization: `Bearer ${token}` } }),
      );
    const original = principal(tokens.access_token)!;
    const launched = await f.write(
      "session_launch",
      { project_id: f.a.id, machine_id: f.machines[0].id, harness: "fixture", cwd: "/work/a" },
      original,
    );
    const rotated = await f.auth.exchange(tokenRequest, {
      grant_type: "refresh_token",
      client_id: client.client_id,
      refresh_token: String(tokens.refresh_token),
      resource: f.auth.apiResource,
      resource_grants: JSON.stringify({ project_ids: "*", machine_ids: "*", unassigned: true }),
    });
    expect(principal(tokens.access_token)).toBeNull();
    expect(principal(rotated.access_token)?.resources).toEqual(resources);
    expect(principal(rotated.access_token)?.grant_id).toBe(original.grant_id);
    expect(f.w.executions.managed.authority(launched.command.id)).not.toBeNull();
    f.auth.revokeToken(String(rotated.access_token));
    expect(principal(rotated.access_token)).toBeNull();
    expect(f.w.executions.managed.authority(launched.command.id)).toBeNull();
  } finally {
    f.close();
  }
});

test("agent contributions inherit their task project without an Unassigned grant, whatever the session's projects", async () => {
  const f = await setup();
  try {
    const { p } = await f.agent({ project_ids: [f.a.id], machine_ids: [], unassigned: false }, [
      "tasks:read",
      "tasks:write",
      "docs:read",
      "docs:contribute",
      "docs:publish",
      "sessions:read",
    ]);
    const doc = await f.write(
      "docs_create",
      {
        kind: "html",
        title: "Task evidence",
        task_id: f.ta.id,
        session_id: "project-agent",
        operator_kind: "agent",
      },
      p,
    );
    expect(doc.projectId).toBe(f.a.id);
    expect(f.w.sessions.get("project-agent").project_ids).toEqual([f.a.id]);
    await f.write("sessions_declare", { target_session_id: "other-agent", project_id: f.b.id });
    await f.write(
      "task_comments_add",
      {
        task_id: f.ta.id,
        body: "Cross-project",
        session_id: "other-agent",
        operator_kind: "agent",
      },
      p,
    );
    expect(
      f.w.all("SELECT id FROM task_comments WHERE body='Cross-project' AND session_id IS NOT NULL"),
    ).toHaveLength(1);
  } finally {
    f.close();
  }
});
