import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureLogin } from "../scripts/fixture-auth.ts";
import { serverStatus } from "../server/control.ts";
import { startServer } from "../server/index.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine } from "../shared/contracts.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

const settings = (dataDir: string) => ({
  dataDir,
  port: 0,
  ownerUrl: "http://localhost:0",
  gitSyncSeconds: 0,
});

test("a slow SQLite read allows another API read and a write to finish first", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-read-"));
  const running = await startServer(settings(dataDir));
  const db = new Database(join(dataDir, "allgather.sqlite"));
  try {
    const origin = running.settings.ownerUrl,
      cookie = await fixtureLogin(dataDir, origin);
    const call = async (name: string, input: unknown = {}) => {
      const response = await fetch(`${origin}/api/operations/${name}`, {
        method: "POST",
        headers: { origin, cookie, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return (await response.json()) as { result?: unknown; error?: { code: string } };
    };
    await Promise.all([call("projects_list"), call("sessions_search")]);
    db.exec(`ALTER TABLE storage_observations RENAME TO saved_observations;
      CREATE VIEW storage_observations AS WITH RECURSIVE steps(n) AS
      (VALUES(1) UNION ALL SELECT n+1 FROM steps WHERE n<4000000)
      SELECT 1 id,'slow' at,json_object('count',max(n)) value FROM steps`);
    let finished = false;
    const slow = call("storage_get").finally(() => {
      finished = true;
    });
    await Bun.sleep(30);
    const created = await call("projects_create", {
      operation_key: randomUUID(),
      name: "During read",
    });
    expect(created.result).toMatchObject({ name: "During read" });
    expect((await call("projects_list")).result).toContainEqual(
      expect.objectContaining({ name: "During read" }),
    );
    expect((await call("projects_get", { project_id: "missing" })).error?.code).toBe("not_found");
    expect(finished).toBe(false);
    expect((await slow).result).toEqual({ at: "slow", count: 4000000 });
  } finally {
    db.close();
    await running.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 15000);

test("a writer waiting for SQLite leaves HTTP and authenticated local control responsive", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-writer-"));
  const running = await startServer(settings(dataDir));
  const db = new Database(join(dataDir, "allgather.sqlite"));
  try {
    const origin = running.settings.ownerUrl,
      cookie = await fixtureLogin(dataDir, origin);
    const controller = new AbortController();
    const events = await fetch(`${origin}/api/events`, {
      headers: { cookie },
      signal: controller.signal,
    });
    if (!events.body) throw new Error("Missing event stream");
    const reader = events.body.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toContain("ready");
    db.exec("BEGIN IMMEDIATE");
    const write = fetch(`${origin}/api/operations/projects_create`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "After lock", operation_key: randomUUID() }),
    });
    await Bun.sleep(100);
    const health = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
    expect(await health.json()).toMatchObject({ ok: true });
    expect((await serverStatus(dataDir)).state).toBe("running");
    db.exec("ROLLBACK");
    expect(await (await write).json()).toMatchObject({ result: { name: "After lock" } });
    expect(await next()).toContain("projects");
    controller.abort();
  } finally {
    db.close();
    await running.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 15000);

test("Tower upgrades and replies through the database worker", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-socket-"));
  const db = openDatabase(join(dataDir, "allgather.sqlite"));
  const w = new Workspace(db);
  const machine = w.execute(
    "machines_create",
    { name: "Fixture", operation_key: randomUUID() },
    fixtureOwner(w),
  ) as Machine;
  const key = w.executions.issueCredential(machine.id, "Test");
  db.close();
  const running = await startServer(settings(dataDir));
  const NativeSocket = WebSocket as unknown as {
    new (url: string, options: { headers: Record<string, string> }): WebSocket;
  };
  const socket = new NativeSocket(`${running.settings.ownerUrl.replace("http:", "ws:")}/tower`, {
    headers: { authorization: `Bearer ${key.access_key}` },
  });
  try {
    const answer = await new Promise((resolve, reject) => {
      socket.onopen = () =>
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "hello",
            method: "hello",
            params: {
              protocol_version: { major: 1, minor: 4 },
              tower_version: "fixture",
              host_id: "test-host",
              capabilities: ["session-status.v1", "policy-sync.v1"],
            },
          }),
        );
      socket.onmessage = (event) => resolve(JSON.parse(String(event.data)));
      socket.onerror = () => reject(new Error("WebSocket failed"));
      socket.onclose = (event) => reject(new Error(`WebSocket closed ${event.reason}`));
    });
    expect(answer).toMatchObject({ id: "hello", result: expect.any(Object) });
  } finally {
    socket.close();
    await running.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 15000);

test("database startup failures release server ownership", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "allgather-startup-"));
  try {
    const db = new Database(join(dataDir, "allgather.sqlite"), { create: true });
    db.exec("PRAGMA user_version=9999");
    db.close();
    await rejects(startServer(settings(dataDir)), /newer allgather release/);
    expect((await serverStatus(dataDir)).state).toBe("stopped");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
