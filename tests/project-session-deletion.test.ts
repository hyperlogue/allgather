import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import {
  type Operation,
  operations,
  type Project,
  type ProjectDeletePreview,
} from "../shared/contracts.ts";
import { fixtureOwner } from "./fixtures/tower-controls.ts";

test("deleting a project purges captured content and prevents mirrored files from returning", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "project-transcripts-"));
  const db = openDatabase(":memory:");
  const w = new Workspace(db, undefined, undefined, { dataDir });
  const principal = fixtureOwner(w);
  const call = <T>(name: Operation, input: Record<string, unknown>) =>
    w.dispatch(
      name,
      { ...input, ...(operations[name].write ? { operation_key: crypto.randomUUID() } : {}) },
      principal,
    ) as Promise<T>;
  try {
    const project = await call<Project>("projects_create", { name: "Example" });
    const machine = await call<{ id: string }>("machines_create", { name: "Agent" });
    const mirror = w.mirror;
    if (!mirror) throw new Error("Missing transcript storage");
    mirror.reserveBytes = 0;
    const upload = {
      machineId: machine.id,
      harness: "claude-code",
      path: "projects/-work/11111111-2222-4333-8444-555555555555.jsonl",
      generation: 0,
      offset: 0,
      bytes: Buffer.from("sample\n"),
      cwd: null,
      sourceMtime: null,
    };
    await mirror.upload(upload);
    const [session] = w.all<{ session_id: string }>("SELECT session_id FROM transcript_files");
    const target = { target_session_id: session.session_id };
    await call("sessions_declare", { ...target, project_id: project.id });
    await call("session_transcript_import", {
      ...target,
      source_key: "native",
      events: [{ key: "first", kind: "agent_message_chunk", payload: { text: "message" } }],
    });
    const asset = await call<{ blob_hash: string }>("session_assets_add", {
      ...target,
      media_type: "text/plain",
      data: Buffer.from("asset").toString("base64"),
    });
    const path = join(mirror.root, machine.id, upload.harness, upload.path);
    expect(existsSync(path)).toBe(true);
    expect(() => w.run("DELETE FROM session_event_content")).toThrow(
      "Retain deleted event identity",
    );
    const preview = await call<ProjectDeletePreview>("projects_delete_preview", {
      project_id: project.id,
    });
    expect(preview.sessions).toBe(1);
    const deletion = {
      project_id: project.id,
      expected_revision: project.revision,
      confirm_slug: project.slug,
      preview_token: preview.preview_token,
    };
    w.run(
      `INSERT INTO session_runtimes(id,session_id,machine_id,cwd,protocol,generation,state,last_seen_at)
      VALUES('runtime',?,?,'/work','acp','generation','running',?)`,
      session.session_id,
      machine.id,
      w.now(),
    );
    await expect(call("projects_delete", deletion)).rejects.toThrow("End active");
    expect(existsSync(path)).toBe(true);
    expect(w.sessions.get(session.session_id).project_ids).toEqual([project.id]);
    w.run("UPDATE session_runtimes SET state='ended' WHERE id='runtime'");
    await call("projects_delete", deletion);
    expect(existsSync(path)).toBe(false);
    await expect(mirror.upload(upload)).rejects.toThrow("deleted");
    expect(w.one("SELECT 1 FROM blobs WHERE hash=?", asset.blob_hash)).toBeNull();
    for (const table of [
      "session_events",
      "session_event_content",
      "session_assets",
      "agent_sessions",
      "transcript_sources",
    ])
      expect(w.one(`SELECT 1 FROM ${table}`)).toBeNull();
    expect(w.all("PRAGMA foreign_key_check")).toHaveLength(0);
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
