import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, SCHEMA_VERSION } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { Machine, SessionCommand, SessionRuntime } from "../shared/contracts.ts";
import { restoreArtifactNames } from "./fixtures/artifact-names.ts";
import { fixtureOwner, fullControls } from "./fixtures/tower-controls.ts";

for (const prior of ["queued", "sent"] as const)
  test(`ACP cutoff retires ${prior} legacy work while retaining history and terminal sessions`, () => {
    const root = mkdtempSync(join(tmpdir(), "ag-acp-migration-")),
      path = join(root, "data.sqlite");
    let db = openDatabase(path);
    try {
      const w = new Workspace(db),
        owner = fixtureOwner(w);
      const machine = w.execute(
        "machines_create",
        { operation_key: "machine", name: "Fixture" },
        owner,
      ) as Machine;
      w.run(
        "UPDATE machines SET connected=1,harnesses=?,harness_controls=?,capabilities=? WHERE id=?",
        JSON.stringify(["fixture"]),
        JSON.stringify({ fixture: fullControls() }),
        JSON.stringify(["acp-proxy.v1"]),
        machine.id,
      );
      const opened = w.execute(
        "session_launch",
        { operation_key: "launch", machine_id: machine.id, harness: "fixture", cwd: "/work" },
        owner,
      ) as { runtime: SessionRuntime; command: SessionCommand; session: { id: string } };
      w.run("UPDATE session_commands SET state=? WHERE id=?", prior, opened.command.id);
      const terminalOpened = w.execute(
        "session_launch",
        {
          operation_key: "terminal-fixture",
          machine_id: machine.id,
          harness: "fixture",
          cwd: "/work",
        },
        owner,
      ) as { runtime: SessionRuntime };
      const terminalControls = JSON.stringify({
        protocol: "terminal",
        capabilities: [],
        cancel_mode: "runtime",
      });
      w.run(
        "UPDATE session_runtimes SET protocol='terminal',controls=? WHERE id=?",
        terminalControls,
        terminalOpened.runtime.id,
      );
      const source = w.executions.source(
        opened.session.id,
        opened.runtime.id,
        "acp_stream",
        opened.runtime.generation,
        "tower-session.v1",
        "complete",
      );
      w.executions.append(
        source,
        [
          {
            key: "history",
            kind: "agent_message_chunk",
            payload: { content: { type: "text", text: "Retained history" } },
          },
        ],
        false,
      );
      const history = db.query("SELECT payload FROM session_event_content").get();
      w.run(
        "INSERT INTO session_requests(id,session_id,runtime_id,runtime_generation,source_request_id,kind,payload,state) VALUES(?,?,?,?,?,'permission','{}','pending')",
        "request",
        opened.session.id,
        opened.runtime.id,
        opened.runtime.generation,
        "native-request",
      );
      w.run(
        "INSERT INTO private_request_metadata(request_id,owner_id,source_revision,native_id,fingerprint,prompt_command_id,retired) VALUES('request','owner',1,'7',?,?,0)",
        "0".repeat(64),
        opened.command.id,
      );
      restoreArtifactNames(db);
      db.exec("DROP TABLE acp_connections; PRAGMA user_version=42;");
      db.close();
      db = openDatabase(path);
      const legacy = db
        .query("SELECT fenced,connected,controls FROM session_runtimes WHERE id=?")
        .get(opened.runtime.id);
      expect(legacy).toEqual({ fenced: 1, connected: 0, controls: null });
      expect(
        db.query("SELECT state FROM session_commands WHERE id=?").get(opened.command.id),
      ).toEqual({ state: prior === "queued" ? "failed" : "unknown" });
      expect(
        db
          .query("SELECT fenced,controls FROM session_runtimes WHERE id=?")
          .get(terminalOpened.runtime.id),
      ).toEqual({ fenced: 0, controls: terminalControls });
      expect(db.query("SELECT payload FROM session_event_content").get()).toEqual(history);
      expect(db.query("SELECT state FROM session_requests WHERE id='request'").get()).toEqual({
        state: "stale",
      });
      expect(
        db.query("SELECT retired FROM private_request_metadata WHERE request_id='request'").get(),
      ).toEqual({ retired: 1 });
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
      const reader = new Workspace(db);
      expect(reader.executions.runtime(opened.session.id)?.migration_required).toBe(true);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
