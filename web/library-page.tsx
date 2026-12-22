import type { Block } from "@blocknote/core";
import { en, zh } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, useCreateBlockNote } from "@blocknote/react";
import { useEffect, useRef, useState } from "react";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import type { DocDetail, DocVersion } from "../shared/docs.ts";
import { call } from "./api.ts";
import { PageBlocks } from "./doc/components/PageBlocks.tsx";
import { PageLinkDialog } from "./doc/components/PageLinkDialog.tsx";
import { type PageSaveState, PageToolbar } from "./doc/components/PageToolbar.tsx";
import { useLocale, useTranslation } from "./doc/i18n.ts";
import { live as liveUpdates } from "./live.ts";
import { registerPageSync } from "./page-sync.ts";
import { useTheme } from "./theme.ts";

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
  detail,
  seq,
  select,
  onDiscuss,
  blockJump,
}: {
  detail: DocDetail;
  seq: number | null;
  select: (seq: number | null) => void;
  onDiscuss: (id: string) => void;
  blockJump: { id: string; nonce: number } | null;
}) {
  const { id } = detail;
  const active = detail.state === "active";
  const { t } = useTranslation();
  const locale = useLocale();
  const dictionary = locale === "zh-cn" ? zh : en;
  const theme = useTheme();
  const changeNumber = useRef(0);
  const [doc] = useState(() => new Y.Doc()),
    [ready, setReady] = useState(false),
    [status, setStatus] = useState<PageSaveState>("loading"),
    [revision, setRevision] = useState(0),
    [error, setError] = useState(""),
    [snapshot, setSnapshot] = useState<number | null>(null),
    [busy, setBusy] = useState(false),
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
      dictionary: {
        ...dictionary,
        placeholders: { ...dictionary.placeholders, default: t("pageEditor.placeholder") },
      },
      domAttributes: { editor: { "aria-label": t("pageEditor.editor") } },
      collaboration: {
        fragment: doc.getXmlFragment("prosemirror"),
        user: { name: "Owner", color: "#6253bd" },
      },
    }),
    [doc, locale],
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
        doc_id: id,
        version_seq: seq ?? undefined,
        vector: encode(Y.encodeStateVector(doc)),
      });
      if (!live) throw new Error("Page closed");
      Y.applyUpdate(doc, decode(remote.state), "server");
      let revision = remote.revision;
      const sent = changeNumber.current;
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
            doc_id: id,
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
        setRevision(revision);
        setStatus(sent === changeNumber.current ? "saved" : "saving");
        if (sent !== changeNumber.current && timer === undefined) timer = setTimeout(run, 1200);
        setError("");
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
          setStatus(navigator.onLine ? "failed" : "offline");
          setError(navigator.onLine ? e.message : "");
          if (seq === null) timer = setTimeout(run, Math.min(60000, 5000 * 2 ** failures++));
        },
      );
    };
    const edited = (_update: Uint8Array, origin: unknown) => {
      if (origin === "server" || origin === persistence) return;
      changeNumber.current++;
      if (timer === undefined) timer = setTimeout(run, 1200);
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
  const [missingBlock, setMissingBlock] = useState(false);
  const [actionError, setActionError] = useState("");
  useEffect(() => {
    if (snapshot === null) return;
    const timer = setTimeout(() => setSnapshot(null), 3000);
    return () => clearTimeout(timer);
  }, [snapshot]);
  useEffect(() => {
    if (!ready || !blockJump) return;
    const node = contentRef.current?.querySelector<HTMLElement>(
      `[data-id="${CSS.escape(blockJump.id)}"]`,
    );
    if (node) {
      node.scrollIntoView({ block: "center" });
      setMissingBlock(false);
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
        node.animate([{ background: "var(--accent-surface)" }, { background: "transparent" }], {
          duration: 1400,
        });
    } else setMissingBlock(true);
  }, [ready, blockJump]);
  const action = async (label?: string) => {
    setBusy(true);
    try {
      if (seq !== null) {
        const current = await call<PageState>("docs_page_get", { doc_id: id });
        await call("docs_restore_snapshot", {
          doc_id: id,
          version_seq: seq,
          expected_revision: current.revision,
          operation_key: crypto.randomUUID(),
        });
        select(null);
      } else {
        await synchronize.current();
        const revision = await synchronize.current();
        const version = await call<DocVersion>("docs_snapshot", {
          label: label || undefined,
          doc_id: id,
          expected_revision: revision,
          operation_key: crypto.randomUUID(),
        });
        setSnapshot(version.seq);
      }
    } finally {
      setBusy(false);
    }
  };
  const discuss = async () => {
    try {
      setActionError("");
      const block = editor.getTextCursorPosition().block;
      if (editable) {
        await synchronize.current();
        await synchronize.current();
      }
      onDiscuss(block.id);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    }
  };
  const showLinks = () => setLinkOpen(true);
  const closeLinks = () => {
    setLinkOpen(false);
    requestAnimationFrame(() => editor.focus());
  };
  return (
    <section ref={contentRef} className="page-editor">
      <PageToolbar
        detail={detail}
        seq={seq}
        editor={editor}
        status={status}
        revision={revision}
        ready={ready}
        busy={busy}
        select={select}
        action={action}
        onLink={showLinks}
        onDiscuss={discuss}
      />
      {snapshot !== null && (
        <p className="page-snapshot-notice" role="status">
          {t("pageEditor.savedSnapshot", { seq: snapshot })}
        </p>
      )}
      <div className="page-sheet">
        {(error || status === "offline") && (
          <div className="page-message" role="alert">
            <span>{error || t(ready ? "pageEditor.offline" : "pageEditor.offlineLoad")}</span>
            <button
              type="button"
              onClick={() => {
                setStatus("loading");
                setError("");
                setReload((v) => v + 1);
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        {missingBlock && (
          <p className="page-message" role="status">
            {t("pageEditor.removed")}
          </p>
        )}
        {actionError && (
          <p className="page-message" role="alert">
            {actionError}
          </p>
        )}
        {editable && linkOpen && (
          <PageLinkDialog
            id={id}
            onClose={closeLinks}
            onInsert={(title, href) => {
              const block = editor.getTextCursorPosition().block;
              const content = [{ type: "link" as const, href, content: title }];
              const target =
                block.type === "paragraph" && !block.content.length
                  ? editor.updateBlock(block, { type: "paragraph", content })
                  : editor.insertBlocks([{ type: "paragraph", content }], block, "after")[0];
              editor.setTextCursorPosition(target, "end");
              closeLinks();
            }}
          />
        )}
        {drafts.map((block) => (
          <div className="page-message" key={block.id}>
            <p>
              {t("pageEditor.recovered")} · {editorText(block)}
            </p>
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
              {t("pageEditor.insertDraft")}
            </button>
          </div>
        ))}
        {ready && (
          <BlockNoteViewRaw
            editor={editor}
            theme={theme}
            emojiPicker={false}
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
                setStatus(navigator.onLine ? "saving" : "offline");
              }
            }}
          >
            {editable && !busy && <PageBlocks onLinkDocument={showLinks} />}
          </BlockNoteViewRaw>
        )}
      </div>
    </section>
  );
}
