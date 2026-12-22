import type { BlockNoteEditor } from "@blocknote/core";
import { useEditorState } from "@blocknote/react";
import { useId, useState } from "react";
import type { DocDetail } from "../../../shared/docs.ts";
import { getLanguageTag, useTranslation } from "../i18n.ts";
import { suspendKeys } from "../keys.ts";
import { ChevronDown, StrokeIcon } from "../ui.tsx";
import { PageBlockTrigger } from "./PageBlocks.tsx";

const marks = {
  bold: <path d="M6 4h7a4 4 0 1 1 0 8H6zm0 8h8a4 4 0 0 1 0 8H6z" strokeWidth={2.65} />,
  italic: <path d="M10 4h9M5 20h9m1-16L9 20" />,
  strike: (
    <path d="M17 6c-1-1.5-3-2.5-5-2.5-3.3 0-5.5 1.6-5.5 4 0 1.1.6 2.1 1.6 2.7M3 12h18m-5.2 2.3c1.1.6 1.7 1.5 1.7 2.7 0 2.2-2.4 3.5-5.5 3.5-2.5 0-4.7-1-6-3" />
  ),
  code: <path d="m7 7-5 5 5 5m10-10 5 5-5 5m-3-13-4 16" />,
};
function Formatting({ editor, disabled }: { editor: BlockNoteEditor; disabled: boolean }) {
  const { t } = useTranslation();
  const styles = useEditorState({ editor, selector: ({ editor }) => editor.getActiveStyles() });
  return (Object.keys(marks) as (keyof typeof marks)[]).map((mark) => {
    const label = t(`pageEditor.${mark}`);
    return (
      <button
        key={mark}
        className="page-tool"
        type="button"
        title={label}
        aria-label={label}
        aria-pressed={!!styles[mark]}
        data-mark={mark}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          editor.focus();
          editor.toggleStyles({ [mark]: true });
        }}
      >
        <StrokeIcon>{marks[mark]}</StrokeIcon>
      </button>
    );
  });
}

function showHistory(node: HTMLDialogElement | null) {
  if (!node) return;
  const resume = suspendKeys();
  node.showModal();
  return () => {
    node.close();
    resume();
  };
}

export type PageSaveState = "loading" | "saving" | "saved" | "offline" | "failed";
type PageTools = {
  detail: DocDetail;
  seq: number | null;
  select: (seq: number | null) => void;
  busy: boolean;
  ready: boolean;
  status: PageSaveState;
  revision: number;
  action: (label?: string) => Promise<void>;
};
function PageHistory({
  detail,
  seq,
  select,
  busy,
  ready,
  revision,
  status,
  action,
  close,
}: PageTools & { close: () => void }) {
  const { t } = useTranslation();
  const title = useId();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const current = seq === null;
  const jump = (next: number | null) => {
    close();
    select(next);
  };
  return (
    <dialog
      ref={showHistory}
      className="page-history"
      aria-labelledby={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) close();
      }}
    >
      <div>
        <header>
          <h2 id={title}>{t("version.pageHistory")}</h2>
          <button
            className="page-tool"
            type="button"
            disabled={busy}
            onClick={close}
            aria-label={t("common.close")}
          >
            <StrokeIcon>
              <path d="m6 6 12 12M6 18 18 6" />
            </StrokeIcon>
          </button>
        </header>
        {detail.state === "active" && (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (!current && !confirming) {
                setConfirming(true);
                return;
              }
              const label = new FormData(event.currentTarget).get("label");
              setError("");
              try {
                await action(typeof label === "string" ? label.trim() : undefined);
                close();
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              }
            }}
          >
            {current ? (
              <input
                type="text"
                name="label"
                aria-label={t("pageEditor.label")}
                placeholder={t("pageEditor.label")}
                maxLength={256}
                disabled={busy}
              />
            ) : (
              confirming && <p>{t("pageEditor.confirm")}</p>
            )}
            <button type="submit" className="page-action" disabled={busy || !ready}>
              {t(
                current
                  ? "pageEditor.take"
                  : confirming
                    ? "pageEditor.restoreNow"
                    : "pageEditor.restore",
              )}
            </button>
          </form>
        )}
        {error && (
          <p className="page-message" role="alert">
            {error}
          </p>
        )}
        <div className="page-versions">
          <button
            type="button"
            disabled={busy || current}
            aria-current={current}
            onClick={() => jump(null)}
          >
            <span>{t("version.currentPage")}</span>
            {current && ready && detail.state === "active" && (
              <small>
                {status === "saved"
                  ? t("pageEditor.savedRevision", { revision })
                  : t(`pageEditor.${status}`)}
              </small>
            )}
          </button>
          {detail.versions.toReversed().map((v) => (
            <button
              key={v.seq}
              type="button"
              disabled={busy || v.seq === seq}
              aria-current={v.seq === seq}
              onClick={() => jump(v.seq)}
            >
              <span>
                v{v.seq}
                {v.label && ` · ${v.label}`}
              </span>
              <small>
                {v.publishedBy.sessionId
                  ? (detail.agentLabels?.[v.publishedBy.sessionId] ?? v.publishedBy.sessionId)
                  : t("version.owner")}{" "}
                ·{" "}
                {new Date(v.publishedAt).toLocaleString(getLanguageTag(), {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </small>
            </button>
          ))}
          {detail.versions.length === 0 && <p>{t("pageEditor.historyEmpty")}</p>}
        </div>
      </div>
    </dialog>
  );
}

export function PageToolbar(
  props: PageTools & {
    editor: BlockNoteEditor;
    onLink: () => void;
    onDiscuss: () => void;
  },
) {
  const { detail, seq, editor, busy, ready, status, revision, onLink, onDiscuss, select } = props;
  const { t } = useTranslation();
  const [history, setHistory] = useState(false);
  const active = detail.state === "active";
  const editable = seq === null && active;
  const state = status === "offline" ? t("pageEditor.disconnected") : t(`pageEditor.${status}`);
  const description = status === "saved" ? t("pageEditor.savedRevision", { revision }) : state;
  return (
    <div className="page-toolbar">
      <fieldset className="page-tools" aria-label={t("pageEditor.controls")}>
        {editable && ready && (
          <>
            <PageBlockTrigger
              editor={editor}
              onLinkDocument={onLink}
              className="page-tool"
              disabled={busy}
            >
              <StrokeIcon>
                <path d="M5 12h14M12 5v14" />
              </StrokeIcon>
              <span>{t("pageEditor.insert")}</span>
              <ChevronDown className="page-chevron" />
            </PageBlockTrigger>
            <i />
            <Formatting editor={editor} disabled={busy} />
            <i />
            <button
              className="page-tool"
              type="button"
              disabled={busy}
              title={t("pageEditor.link")}
              aria-label={t("pageEditor.link")}
              aria-haspopup="dialog"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onLink}
            >
              <StrokeIcon>
                <path d="M9.5 14.5l5-5m-2.8-3.1 2.1-2.1a4.2 4.2 0 1 1 6 6l-3 3a4.2 4.2 0 0 1-5.9 0m2.2-2.6a4.2 4.2 0 0 0-5.9 0l-3 3a4.2 4.2 0 1 0 6 6l2.1-2.1" />
              </StrokeIcon>
            </button>
          </>
        )}
        {!editable && (
          <strong>
            {seq === null ? t("pageEditor.readOnly") : t("pageEditor.snapshot", { seq })}
          </strong>
        )}
        {active && ready && (
          <button
            className="page-tool"
            type="button"
            disabled={busy}
            title={t("pageEditor.discuss")}
            aria-label={t("pageEditor.discuss")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onDiscuss}
          >
            <StrokeIcon>
              <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-6 3v-3a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3ZM9 11h6m-3-3v6" />
            </StrokeIcon>
          </button>
        )}
        <div className="page-spacer" />
        {seq !== null && (
          <button
            className="page-tool page-current"
            type="button"
            disabled={busy}
            onClick={() => select(null)}
          >
            {t("version.currentPage")}
          </button>
        )}
        {editable && (
          <span
            className="page-status"
            role="status"
            data-save={status}
            title={description}
            aria-label={description}
          >
            <StrokeIcon strokeWidth={1.7}>
              {status === "saved" ? (
                <path d="M7 18H6a4.5 4.5 0 0 1-.2-9 6.4 6.4 0 0 1 12.4.8A4.2 4.2 0 0 1 18 18h-1m-8-3 2.5 2.5L16 13" />
              ) : status === "failed" || status === "offline" ? (
                <path d="M12 8v5m0 3v.1M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0" />
              ) : (
                <path d="M20 12a8 8 0 1 1-8-8" />
              )}
            </StrokeIcon>
            <span>{state}</span>
          </span>
        )}
        <i />
        <a
          className="page-tool page-external"
          href={`/${detail.id}${seq ? `?version=${seq}` : ""}`}
          target="_blank"
          rel="noreferrer"
          title={t("pageEditor.open")}
          aria-label={t("pageEditor.open")}
        >
          <StrokeIcon>
            <path d="M13 4h7v7m0-7L10 14m0-9H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4" />
          </StrokeIcon>
        </a>
        <button
          className="page-tool"
          type="button"
          disabled={busy}
          onClick={() => setHistory(true)}
          title={t("version.pageHistory")}
          aria-label={t("version.pageHistory")}
          aria-haspopup="dialog"
        >
          <StrokeIcon>
            <path d="M3 4v5h5M3.6 9A9 9 0 1 1 4 16m8-9v5l3 2" />
          </StrokeIcon>
          <span>{t("version.history")}</span>
        </button>
      </fieldset>
      {history && <PageHistory {...props} close={() => setHistory(false)} />}
    </div>
  );
}
