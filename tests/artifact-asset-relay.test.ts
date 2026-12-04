import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Artifact, ArtifactFile } from "../shared/artifacts.ts";
import { type Operation, operations, type Principal, type Project } from "../shared/contracts.ts";

const owner: Principal = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] };

test("a digest reads published bytes only while a granted retained version publishes them", async () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-asset-relay-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    w.dispatch(
      name,
      { ...(operations[name].write ? { operation_key: randomUUID() } : {}), ...input },
      owner,
    ) as Promise<T>;
  const auth = new Auth(db, "http://localhost");
  let principal: Principal | null = owner;
  const authentication = spyOn(auth, "principal").mockImplementation(() => principal);
  const app = createApp(w, auth, new Updates());
  const request = (hash: string, headers: Record<string, string> = {}) =>
    app.fetch(new Request(`http://localhost/api/artifact-blobs/${hash}`, { headers }));
  const publish = async (path: string, project_id: string | null) => {
    const artifact = await call<Artifact>("artifacts_create", {
      kind: "files",
      title: path,
      project_id,
    });
    await call("artifacts_publish", {
      artifact_id: artifact.id,
      expected_seq: 0,
      listen: false,
      content: {
        kind: "files",
        files: [
          {
            path,
            mediaType: "model/example",
            base64: Buffer.from([0, 255, 42, 7]).toString("base64"),
          },
          {
            path: "doc.md",
            mediaType: "text/markdown",
            base64: Buffer.from(`# ${path}`).toString("base64"),
          },
        ],
      },
    });
    const files = await call<ArtifactFile[]>("artifacts_files", {
      artifact_id: artifact.id,
      version_seq: 1,
    });
    return { id: artifact.id, files: Object.fromEntries(files.map((file) => [file.path, file])) };
  };
  try {
    const visible = await call<Project>("projects_create", { name: "Visible" });
    const hidden = await call<Project>("projects_create", { name: "Hidden" });
    const first = await publish("models/a.bin", hidden.id);
    const second = await publish("renamed/b.bin", visible.id);
    const hash = first.files["models/a.bin"]!.hash;
    expect(second.files["renamed/b.bin"]!.hash).toBe(hash);

    const response = await request(hash);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255, 42, 7]));
    expect(response.headers.get("etag")).toBe(`"${hash}"`);
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toStartWith("attachment;");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    const range = await request(hash, { range: "bytes=1-2" });
    expect(range.status).toBe(206);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(new Uint8Array([255, 42]));

    expect((await request(hash.toUpperCase())).status).toBe(400);
    expect((await request("0".repeat(64))).status).toBe(404);
    const rendered = first.files["doc.md"]!.renderedHash!;
    expect(rendered).toMatch(/^[0-9a-f]{64}$/);
    expect((await request(rendered)).status).toBe(404);

    const restricted = { project_ids: [visible.id], machine_ids: [], unassigned: false };
    principal = { id: "reader", kind: "client", scopes: ["artifacts:read"], inlet: "api" };
    expect((await request(hash)).status).toBe(403);
    principal = {
      id: "scoped",
      kind: "client",
      scopes: ["artifacts:read"],
      inlet: "browser",
      resources: restricted,
    };
    expect((await request(hash)).status).toBe(200);
    expect((await request(first.files["doc.md"]!.hash)).status).toBe(404);
    principal = null;
    expect((await request(hash)).status).toBe(401);
    principal = owner;

    await call("artifacts_delete", { artifact_id: first.id });
    expect((await request(hash)).status).toBe(200);
    expect((await request(first.files["doc.md"]!.hash)).status).toBe(404);
    await call("artifacts_delete", { artifact_id: second.id });
    expect((await request(hash)).status).toBe(404);
  } finally {
    authentication.mockRestore();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
