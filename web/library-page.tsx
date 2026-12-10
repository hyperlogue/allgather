import type { Block } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, useCreateBlockNote } from "@blocknote/react";
import "@blocknote/core/style.css";
import "@blocknote/react/style.css";
import { useEffect, useRef, useState } from "react";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import type { ArtifactDetail, ArtifactVersion } from "../shared/artifacts.ts";
import { documentIdPattern } from "../shared/library.ts";
import { call } from "./api.ts";
import { LinkTarget } from "./context.tsx";
import { live as liveUpdates } from "./live.ts";
import { registerPageSync } from "./page-sync.ts";

function encode(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
const decode = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
type PageState = { hash: string; state: string; vector: string; revision: number; blocks: Block[] };
function editedBlocks(key: string): Record<string, Block> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "{}");
  } catch {
    return {};
  }
}
function editorText(block: Block): string {
  return Array.isArray(block.content)
    ? block.content.map((c) => ("text" in c ? c.text : "")).join("")
    : block.type;
}
function blockIds(blocks: Block[], ids = new Set<string>()) {
  for (const b of blocks) {
    ids.add(b.id);
    blockIds(b.children, ids);
  }
  return ids;
}
export function LibraryPage({
  id,
  seq,
  active,
  select,
  onReview,
  onDiscuss,
  blockJump,
}: {
  id: string;
  seq: number | null;
  active: boolean;
  select: (seq: number | null) => void;
  onReview?: (version: number) => void;
  onDiscuss: (id: string) => void;
  blockJump: { id: string; nonce: number } | null;
}) {
  const [doc] = useState(() => new Y.Doc()),
    [ready, setReady] = useState(false),
    [status, setStatus] = useState("Opening Page…"),
    [busy, setBusy] = useState(false),
    [label, setLabel] = useState(""),
    [refTarget, setRefTarget] = useState(""),
    [linkOpen, setLinkOpen] = useState(false),
    [drafts, setDrafts] = useState<Block[]>([]),
    [reload, setReload] = useState(0);
  const editable = active && seq === null,
    cacheKey = `allgather:page:${id}`,
    draftKey = `${cacheKey}:drafts`,
    synchronize = useRef<() => Promise<number>>(async () => {
      throw new Error("Page is still loading");
    });
  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("prosemirror"),
        user: { name: "Owner", color: "#6253bd" },
      },
    }),
    [doc],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry opens the same Page again.
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout> | undefined,
      failures = 0,
      flight: Promise<number> | undefined;
    const persistence = seq === null ? new IndexeddbPersistence(cacheKey, doc) : null;
    async function exchange() {
      const remote = await call<PageState>("docs_page_get", {
        artifact_id: id,
        version_seq: seq ?? undefined,
        vector: encode(Y.encodeStateVector(doc)),
      });
      if (!live) throw new Error("Page closed");
      Y.applyUpdate(doc, decode(remote.state), "server");
      let revision = remote.revision;
      const edits = editedBlocks(draftKey);
      const present = blockIds(remote.blocks);
      const missing = Object.values(edits).filter(
        (b) => !present.has(b.id) && !editor.getBlock(b.id),
      );
      if (editable) {
        const update = Y.encodeStateAsUpdate(doc, decode(remote.vector));
        const sharedHash = Array.from(
          new Uint8Array(
            await crypto.subtle.digest("SHA-256", new Uint8Array(Y.encodeStateAsUpdate(doc))),
          ),
          (b) => b.toString(16).padStart(2, "0"),
        ).join("");
        if (update.length > 2 && sharedHash !== remote.hash) {
          const saved = await call<{ revision: number }>("docs_page_sync", {
            artifact_id: id,
            update: encode(update),
            operation_key: crypto.randomUUID(),
          });
          revision = saved.revision;
        }
        if (live) {
          const current = editedBlocks(draftKey);
          for (const [id, block] of Object.entries(edits))
            if (
              !missing.some((b) => b.id === id) &&
              JSON.stringify(current[id]) === JSON.stringify(block)
            )
              delete current[id];
          localStorage.setItem(draftKey, JSON.stringify(current));
          setDrafts(missing);
        }
      }
      if (live) {
        setReady(true);
        setStatus(seq === null ? `Saved · revision ${revision}` : `Snapshot v${seq}`);
      }
      return revision;
    }
    const sync = () =>
      (flight ??= exchange().finally(() => {
        flight = undefined;
      }));
    synchronize.current = sync;
    const unregister = editable ? registerPageSync(id, sync) : undefined;
    const run = () => {
      clearTimeout(timer);
      timer = undefined;
      void sync().then(
        () => {
          failures = 0;
        },
        (e) => {
          if (!live) return;
          setStatus(navigator.onLine ? e.message : "Offline · changes saved on this device");
          if (seq === null) timer = setTimeout(run, Math.min(60000, 5000 * 2 ** failures++));
        },
      );
    };
    const edited = (_update: Uint8Array, origin: unknown) => {
      if (origin !== "server" && origin !== persistence && timer === undefined)
        timer = setTimeout(run, 2000);
    };
    let stopLive: (() => void) | undefined;
    void (async () => {
      if (persistence) await persistence.whenSynced;
      if (!live) return;
      if (doc.getXmlFragment("prosemirror").length) setReady(true);
      run();
      if (seq !== null) return;
      stopLive = liveUpdates.subscribe({ fast: [`doc:${id}`] }, run);
      if (editable) doc.on("update", edited);
    })();
    window.addEventListener("online", run);
    return () => {
      live = false;
      unregister?.();
      clearTimeout(timer);
      stopLive?.();
      doc.off("update", edited);
      window.removeEventListener("online", run);
      void persistence?.destroy();
    };
  }, [doc, id, cacheKey, draftKey, seq, editable, editor, reload]);
  const contentRef = useRef<HTMLElement>(null);
  const [anchorNotice, setAnchorNotice] = useState("");
  useEffect(() => {
    if (!ready || !blockJump) return;
    const node = contentRef.current?.querySelector<HTMLElement>(
      `[data-id="${CSS.escape(blockJump.id)}"]`,
    );
    if (node) {
      node.scrollIntoView({ block: "center" });
      setAnchorNotice("");
    } else setAnchorNotice("This block was removed from this Page.");
  }, [ready, blockJump]);
  const action = async (mode: "restore" | "snapshot" | "review") => {
    setBusy(true);
    try {
      if (mode === "restore") {
        const current = await call<PageState>("docs_page_get", { artifact_id: id });
        await call("docs_restore_snapshot", {
          artifact_id: id,
          version_seq: seq,
          expected_revision: current.revision,
          operation_key: crypto.randomUUID(),
        });
        select(null);
      } else {
        await synchronize.current();
        const revision = await synchronize.current();
        const version = await call<ArtifactVersion>("docs_snapshot", {
          label: label.trim() || undefined,
          artifact_id: id,
          expected_revision: revision,
          operation_key: crypto.randomUUID(),
        });
        if (mode === "review") onReview?.(version.seq);
        else select(version.seq);
      }
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section ref={contentRef} className="p-4">
      <div className="flex flex-wrap items-center gap-3 p-2">
        <span role="status">{status}</span>
        <a
          href={`/${encodeURIComponent(id)}${seq ? `?version=${seq}` : ""}`}
          target="_blank"
          rel="noreferrer"
        >
          {seq ? `Link to v${seq}` : "Current Page link"}
        </a>
        {anchorNotice && <span role="status">{anchorNotice}</span>}
        {active && ready && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={async () => {
              const block = editor.getTextCursorPosition().block;
              try {
                if (editable) {
                  await synchronize.current();
                  await synchronize.current();
                }
                onDiscuss(block.id);
              } catch (e) {
                setStatus(String(e));
              }
            }}
          >
            Discuss this block
          </button>
        )}
        {!ready && (
          <button type="button" onClick={() => setReload((v) => v + 1)}>
            Retry
          </button>
        )}
        {editable && (
          <>
            <input
              aria-label="Snapshot label"
              placeholder="Snapshot label (optional)"
              maxLength={256}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <button type="button" disabled={busy || !ready} onClick={() => void action("snapshot")}>
              Take snapshot
            </button>
            {onReview && (
              <button type="button" disabled={busy || !ready} onClick={() => void action("review")}>
                Snapshot and request review
              </button>
            )}
          </>
        )}
        {seq !== null && (
          <>
            <button type="button" onClick={() => select(null)}>
              Open current Page
            </button>
            {active && (
              <button
                type="button"
                disabled={busy || !ready}
                onClick={() => void action("restore")}
              >
                Restore into current Page
              </button>
            )}
          </>
        )}
      </div>
      {editable && ready && (
        <button type="button" className="px-2" onClick={() => setLinkOpen((v) => !v)}>
          Link document
        </button>
      )}
      {editable && linkOpen && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const [target, version] = refTarget.split("@");
            if (!documentIdPattern.test(target)) {
              setStatus("Enter a document ID");
              return;
            }
            try {
              const ref = await call<ArtifactDetail>("docs_get", { artifact_id: target });
              if (version && !ref.versions.some((v) => String(v.seq) === version))
                throw new Error("Choose a saved version");
              const title = (ref.title || "Untitled document") + (version ? ` · v${version}` : "");
              editor.insertBlocks(
                [
                  {
                    type: "paragraph",
                    content: [
                      {
                        type: "link",
                        href: `/${target}${version ? `?version=${version}` : ""}`,
                        content: title,
                      },
                    ],
                  },
                ],
                editor.getTextCursorPosition().block,
                "after",
              );
              setRefTarget("");
              setLinkOpen(false);
            } catch (e) {
              setStatus(String(e));
            }
          }}
        >
          <LinkTarget target={refTarget} setTarget={setRefTarget} />
          <button type="submit">Insert document link</button>
        </form>
      )}
      {editable && ready && (
        <label>
          Add block{" "}
          <select
            defaultValue=""
            onChange={(e) => {
              const type = e.target.value as
                | "paragraph"
                | "heading"
                | "bulletListItem"
                | "numberedListItem"
                | "checkListItem"
                | "quote"
                | "codeBlock";
              if (!type) return;
              const [block] = editor.insertBlocks(
                [{ type }],
                editor.getTextCursorPosition().block,
                "after",
              );
              editor.setTextCursorPosition(block, "start");
              editor.focus();
              e.target.value = "";
            }}
          >
            <option value="">Choose block type</option>
            {[
              "paragraph",
              "heading",
              "bulletListItem",
              "numberedListItem",
              "checkListItem",
              "quote",
              "codeBlock",
            ].map((v, i) => (
              <option value={v} key={v}>
                {
                  [
                    "Paragraph",
                    "Heading",
                    "Bulleted list",
                    "Numbered list",
                    "Checklist",
                    "Quote",
                    "Code",
                  ][i]
                }
              </option>
            ))}
          </select>
        </label>
      )}
      {drafts.map((block) => (
        <div key={block.id}>
          <p>Recovered draft · {editorText(block)}</p>
          <button
            type="button"
            onClick={() => {
              const current = editedBlocks(draftKey);
              editor.insertBlocks(
                [{ ...block, id: crypto.randomUUID(), children: [] }],
                editor.document.at(-1)!,
                "after",
              );
              delete current[block.id];
              localStorage.setItem(draftKey, JSON.stringify(current));
              setDrafts(drafts.filter((b) => b.id !== block.id));
            }}
          >
            Insert as new block
          </button>
        </div>
      ))}
      {ready && (
        <BlockNoteViewRaw
          editor={editor}
          editable={editable && !busy}
          formattingToolbar={false}
          sideMenu={false}
          slashMenu={false}
          linkToolbar={false}
          filePanel={false}
          tableHandles={false}
          onChange={(_, context) => {
            if (!editable) return;
            const edits = editedBlocks(draftKey);
            let local = false;
            for (const change of context.getChanges()) {
              if (change.source.type === "yjs-remote") continue;
              local = true;
              if (change.type === "update") edits[change.block.id] = change.block;
              if (change.type === "delete") delete edits[change.block.id];
            }
            if (local) {
              localStorage.setItem(draftKey, JSON.stringify(edits));
              setStatus("Changes saved on this device");
            }
          }}
        />
      )}
    </section>
  );
}
