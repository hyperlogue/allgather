import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Block } from "@blocknote/core";
import * as Y from "yjs";
import { openDatabase, writeDatabaseSnapshot } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";
import type { ArtifactThread } from "../shared/artifacts.ts";
import type { Operation, Principal } from "../shared/contracts.ts";

test("independent Page edits merge; stale or invalid batches roll back; snapshots survive edits, restore and copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pages-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, () => new Date(), undefined, { dataDir: root });
  const owner: Principal = { kind: "owner", id: "owner", inlet: "browser", scopes: ["admin"] };
  const call = <T>(op: Operation, input: Record<string, unknown>) =>
    w.dispatch(
      op,
      { ...(op === "docs_page_get" ? {} : { operation_key: crypto.randomUUID() }), ...input },
      owner,
    ) as Promise<T>;
  try {
    const { id } = await call<{ id: string }>("docs_create", { kind: "page", title: "Rollout" });
    const args = { artifact_id: id };
    const read = (seq?: number) =>
      call<{ revision: number; blocks: Block[]; state: string }>("docs_page_get", {
        ...args,
        version_seq: seq,
      });
    const first = await read(),
      block = first.blocks[0].id;
    const peers = [new Y.Doc(), new Y.Doc()];
    for (const doc of peers) Y.applyUpdate(doc, Buffer.from(first.state, "base64"));
    addText(peers[0], "one");
    addText(peers[1], "two");
    for (const doc of peers)
      await call("docs_page_sync", {
        ...args,
        update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64"),
      });
    const both = await read();
    expect(JSON.stringify(both.blocks)).toContain("one");
    expect(JSON.stringify(both.blocks)).toContain("two");
    const edit = {
      ...args,
      expected_revision: both.revision,
      operation_key: "batch",
      edits: [
        { op: "insert", after: block, block: { id: "notes", type: "paragraph", content: "notes" } },
      ],
    };
    const result = await call<{ revision: number }>("docs_page_edit", edit);
    expect(await call<{ revision: number }>("docs_page_edit", edit)).toEqual(result);
    await expect(call("docs_page_edit", { ...edit, operation_key: "stale" })).rejects.toThrow(
      "revision",
    );
    const current = await read();
    expect(current.blocks.length).toBe(2);
    await expect(
      call("docs_page_edit", {
        ...args,
        expected_revision: current.revision,
        edits: [
          { op: "delete", id: "notes" },
          { op: "delete", id: "absent" },
        ],
      }),
    ).rejects.toThrow("Unknown block");
    expect((await read()).revision).toBe(current.revision);
    for (let i = 0; i < 2; i++)
      expect(
        (
          await call<{ seq: number }>("docs_snapshot", {
            ...args,
            expected_revision: current.revision,
          })
        ).seq,
      ).toBe(1);
    const thread = await call<ArtifactThread>("doc_threads_add", {
      ...args,
      input: {
        body: "Clarify this paragraph",
        target: { kind: "artifact", pageBlock: { blockId: "notes", snapshot: 1 } },
      },
    });
    const lookup = (history: "latest" | "all") =>
      w.dispatch(
        "docs_search",
        { query: "notes", type: "content", kind: "page", history },
        owner,
      ) as Promise<{ matches: { versionSeq: number | null }[] }>;
    expect((await lookup("latest")).matches.map((m) => m.versionSeq)).toEqual([null]);
    expect(thread.target).toEqual({
      kind: "artifact",
      pageBlock: { blockId: "notes", revision: current.revision, snapshot: 1 },
    });
    await call("docs_page_edit", {
      ...args,
      expected_revision: current.revision,
      edits: [{ op: "delete", id: "notes" }],
    });
    expect((await lookup("latest")).matches).toHaveLength(0);
    expect((await lookup("all")).matches.map((m) => m.versionSeq)).toEqual([1]);
    await expect(
      call("doc_threads_add", {
        ...args,
        input: { body: "Gone", target: { kind: "artifact", pageBlock: { blockId: "notes" } } },
      }),
    ).rejects.toThrow("Unknown block");
    expect(w.artifacts?.conversations.get(thread.id).comments[0].context.versionSeq).toBe(1);
    expect((await read(1)).blocks).toEqual(current.blocks);
    await call("docs_restore_snapshot", {
      ...args,
      expected_revision: current.revision + 1,
      version_seq: 1,
    });
    expect((await read()).blocks).toEqual(current.blocks);
    await expect(
      call("docs_keep_latest", {
        ...args,
        expected_seq: 1,
        expected_revision: current.revision,
        snapshot_current: true,
      }),
    ).rejects.toMatchObject({ code: "revision_conflict" });
    expect(w.artifacts?.store.get(id).state).toBe("active");
    const copy = await call<{ replacementId: string }>("docs_keep_latest", {
      ...args,
      expected_seq: 1,
      expected_revision: (await read()).revision,
    });
    expect(
      (await call<{ blocks: Block[] }>("docs_page_get", { artifact_id: copy.replacementId }))
        .blocks,
    ).toEqual(current.blocks);
    const fresh = await call<{ id: string }>("docs_create", { kind: "page" });
    const req = {
      artifact_id: fresh.id,
      expected_seq: 0,
      expected_revision: 0,
      snapshot_current: true,
      operation_key: "keep-first",
    };
    const captured = await call<{ replacementId: string }>("docs_keep_latest", req);
    expect(await call<typeof captured>("docs_keep_latest", req)).toEqual(captured);
    expect(w.artifacts?.store.version(fresh.id, 1).contentHash).toEqual(
      w.artifacts?.store.version(captured.replacementId, 1).contentHash,
    );
    await call("docs_delete", args);
    expect(w.artifacts!.store.version(copy.replacementId, 1).kind).toBe("page");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("restart and backup preserve the working Page independently of an older snapshot", async () => {
  const root = mkdtempSync(join(tmpdir(), "page-backup-")),
    file = join(root, "live.sqlite"),
    snapshot = join(root, "backup.sqlite");
  let db = openDatabase(file);
  const owner: Principal = { kind: "owner", id: "owner", inlet: "browser", scopes: ["admin"] };
  const open = () => new Workspace(db, undefined, undefined, { dataDir: root });
  let w = open();
  const write = (name: Operation, args: Record<string, unknown>) =>
    w.dispatch(name, { operation_key: crypto.randomUUID(), ...args }, owner);
  try {
    const { id } = (await write("docs_create", { kind: "page" })) as { id: string };
    const args = { artifact_id: id };
    await write("docs_snapshot", { ...args, expected_revision: 0 });
    const v1 = w.artifacts!.store.pages.read(id, 1);
    const restored = (await write("docs_restore_snapshot", {
      ...args,
      expected_revision: 0,
      version_seq: 1,
    })) as { revision: number };
    expect(restored.revision).toBe(1);
    await write("docs_page_edit", {
      ...args,
      expected_revision: 1,
      edits: [{ op: "update", id: v1.blocks[0].id, block: { content: "After snapshot" } }],
    });
    const current = w.artifacts!.store.pages.read(id);
    writeDatabaseSnapshot(db, snapshot);
    for (const path of [file, snapshot]) {
      db.close();
      db = openDatabase(path);
      w = open();
      expect(w.artifacts!.store.pages.read(id)).toEqual(current);
      expect(w.artifacts!.store.pages.read(id, 1)).toEqual(v1);
      await expect(
        w.dispatch("docs_get", { artifact_id: id.replace("doc_", "artifact_") }, owner),
      ).rejects.toThrow("Document not found");
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
function addText(doc: Y.Doc, text: string) {
  const group = doc.getXmlFragment("prosemirror").get(0) as Y.XmlElement,
    container = group.get(0) as Y.XmlElement,
    p = container.get(0) as Y.XmlElement;
  const chars = new Y.XmlText();
  chars.insert(0, text);
  p.insert(0, [chars]);
}

test("browser ownership and a general CLI grant cannot publish by asserting an agent identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "publisher-")),
    db = openDatabase(":memory:"),
    w = new Workspace(db, undefined, undefined, { dataDir: root });
  try {
    const input = {
      kind: "files",
      operation_key: crypto.randomUUID(),
      operator_kind: "agent",
      session_id: "pretend",
    };
    for (const inlet of ["browser", "api"] as const)
      await expect(
        w.dispatch("docs_create", input, { kind: "owner", id: "owner", inlet, scopes: ["admin"] }),
      ).rejects.toMatchObject({ code: "agent_publication_required" });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
