import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DocComment, DocDetail, DocVersion } from "../../../shared/docs.ts";
import { formatBytes } from "../../../shared/format-bytes.ts";
import { syncOpenPage } from "../../page-sync.ts";
import { showEditedComment } from "../doc-refresh.ts";
import { useOptimisticDoc } from "../doc-thread-status.ts";
import { useDocClient, useDocUI } from "../doc-ui-context.tsx";
import { getLanguageTag, useTranslation } from "../i18n.ts";
import { useKeyBindings } from "../keys.ts";
import type { MessageRef } from "../markdown.ts";
import { useIsMobile } from "../mobile/useIsMobile.ts";

import {
  Button,
  CopyMeta,
  MoreActionsButton,
  StrokeIcon,
  useEscape,
  usePopoverFocus,
} from "../ui.tsx";
import { useDocHandoff } from "../useDocHandoff.ts";
import { AgentName } from "./AgentName.tsx";
import { CommandPaletteButton } from "./CommandPalette.tsx";
import { DocActionDialog } from "./DocActionDialog.tsx";
import { DocDiscussionToggle } from "./DocDiscussionToggle.tsx";
import { DocAgentsButton, DocHandoffButton } from "./DocHandoffButton.tsx";
import { DocHandoffNotice } from "./DocHandoffNotice.tsx";
import { DocKindIcon } from "./DocKindIcon.tsx";
import { DocPreviewSecurity } from "./DocPreviewSecurity.tsx";
import { RequestReviewButton } from "./DocReviewRequest.tsx";
import { DocTitleCard } from "./DocTitleCard.tsx";
import { DocOpenLatest, DocVersionSelect } from "./DocVersionSelect.tsx";
import { MessageProse } from "./Message.tsx";
import { Notification, type NotificationProps } from "./Notifications.tsx";
import { WorkspaceHeader } from "./WorkspaceHeader.tsx";

function DocSendComments({ detail, visible }: { detail: DocDetail; visible: boolean }) {
  const handoff = useDocHandoff(detail);
  const root = useRef<HTMLDivElement>(null);
  useKeyBindings({
    handOff:
      visible && handoff.showAction
        ? () => root.current?.querySelector<HTMLButtonElement>("[data-doc-handoff]")?.click()
        : undefined,
  });
  return (
    <div
      ref={root}
      className="r3-nav-handoff relative shrink-0"
      aria-hidden={!visible}
      inert={!visible}
    >
      <div className="r3-nav-handoff-content flex min-w-0 justify-end">
        {handoff.showAction && (
          <div className="flex shrink-0 items-center pr-2">
            <DocHandoffButton handoff={handoff} active={visible} />
          </div>
        )}
      </div>
      <DocHandoffNotice handoff={handoff} />
    </div>
  );
}
function DocHistoryComment({ comment, readOnly }: { comment: DocComment; readOnly: boolean }) {
  const { t } = useTranslation();
  const docApi = useDocClient();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState(comment.body);
  const save = useMutation({
    mutationFn: async () => ({
      original: comment,
      saved: await docApi.editComment(comment.id, body),
    }),
    onSuccess: ({ original, saved }) => {
      showEditedComment(qc, original, saved);
      setEditing(false);
      void qc.invalidateQueries({ queryKey: ["docs"] });
    },
  });
  return (
    <div data-doc-comment={comment.id} className="mt-1">
      {editing && !readOnly ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (body.trim()) save.mutate();
          }}
        >
          <textarea
            aria-label={t("header.editTrashComment")}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            className="w-full resize-y rounded-none border border-neutral-300 bg-transparent p-2 dark:border-neutral-700"
          />
          <div className="mt-1 flex gap-2">
            <Button type="submit" disabled={save.isPending || !body.trim()}>
              {t("header.saveComment")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => setEditing(false)}
            >
              {t("common.cancel")}
            </Button>
          </div>
          {save.error && <p role="alert">{save.error.message}</p>}
        </form>
      ) : (
        <>
          <MessageProse source={comment.body} />
          {!readOnly && (
            <Button
              variant="ghost"
              onClick={() => {
                setBody(comment.body);
                save.reset();
                setEditing(true);
              }}
            >
              {t("header.editComment")}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
export function DocTrashDialog({
  detail,
  openCopy,
  onCancel,
  onDone,
}: {
  detail: DocDetail;
  openCopy: (id: string) => void;
  onCancel: () => void;
  onDone: (notice: Omit<NotificationProps, "onDismiss">) => void;
}) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState("");
  const [copy, setCopy] = useState(false);
  const [source, setSource] = useState(detail);
  const [snapshotCurrent, setSnapshotCurrent] = useState(!detail.latestVersion);
  const [loading, setLoading] = useState(detail.kind === "page");
  const [loadError, setLoadError] = useState("");
  const seq = source.latestVersion?.seq ?? 0;
  const docId = detail.id;
  const [operationKey] = useState(() => crypto.randomUUID());
  const request = useRef<{
    comment: { body: string };
    operationKey: string;
  } | null>(null);
  const docApi = useDocClient();
  const qc = useQueryClient();
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  useEffect(() => {
    if (detail.kind !== "page") return;
    let live = true;
    void syncOpenPage(docId)
      .then(() => docApi.detail(docId))
      .then((fresh) => {
        if (live) {
          setSource(fresh);
          setSnapshotCurrent(!fresh.latestVersion);
        }
      })
      .catch((e) => live && setLoadError(String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [docId, docApi, detail.kind]);
  const trash = useMutation({
    mutationFn: () => {
      // A lost response retries exactly the original transition and message.
      request.current ??= {
        comment: {
          body: message,
        },
        operationKey,
      };
      if (copy)
        return docApi.keepLatest(
          docId,
          seq,
          operationKey,
          request.current.comment.body,
          source.pageRevisions?.current,
          detail.kind === "page" && snapshotCurrent,
        );
      return docApi.lifecycle(docId, { event: "trashed", ...request.current });
    },
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ["doc", docId] });
      void qc.invalidateQueries({ queryKey: ["docs"] });
      if ("replacementId" in result && typeof result.replacementId === "string")
        openCopy(result.replacementId);
      onDone({
        title: t("header.docTrashed"),
        tone: "success",
        message: result.event.comment?.body ? t("header.yourCommentIsSavedInTheDoc") : undefined,
      });
    },
  });
  return (
    <dialog
      ref={dialog}
      aria-labelledby="doc-trash-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!trash.isPending) onCancel();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-neutral-300 bg-white p-5 text-neutral-900 r3-modal backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          trash.mutate();
        }}
      >
        <h2 id="doc-trash-title" className="font-semibold">
          {t("common.trashDoc")}
        </h2>
        <p className="mt-2 text-sm text-neutral-500">
          {t("header.optionallyLeaveAMessageForTheCurrent")}
        </p>
        <p>{t("header.trashRetention", { days: detail.trashRetentionDays })}</p>
        {(seq > 0 || detail.kind === "page") && (
          <label className="flex gap-2">
            <input
              type="checkbox"
              disabled={trash.isPending || request.current !== null}
              checked={copy}
              onChange={(e) => setCopy(e.target.checked)}
            />
            {detail.kind === "page" ? "Keep a copy as a new Page" : t("header.keepLatest", { seq })}
          </label>
        )}
        {copy && detail.kind === "page" && (
          <fieldset disabled={loading || trash.isPending || !!request.current}>
            <legend>Page content to keep</legend>
            {seq > 0 && (
              <label className="block">
                <input
                  type="radio"
                  name="copy-source"
                  checked={!snapshotCurrent}
                  onChange={() => setSnapshotCurrent(false)}
                />{" "}
                Keep snapshot v{seq} · revision {source.pageRevisions?.saved}
              </label>
            )}
            <label className="block">
              <input
                type="radio"
                name="copy-source"
                checked={snapshotCurrent}
                onChange={() => setSnapshotCurrent(true)}
              />{" "}
              Snapshot current edits and keep · revision {source.pageRevisions?.current}
            </label>
          </fieldset>
        )}
        {copy && !!source.openWork?.length && (
          <div>
            <h3>Work that stays on the original</h3>
            <ul>
              {source.openWork.map((item) => (
                <li key={item.id}>
                  {item.kind === "task" ? "Review task" : "Open thread"} · {item.label}
                </li>
              ))}
            </ul>
          </div>
        )}
        {loadError && <p role="alert">{loadError}</p>}
        <textarea
          aria-label={t("header.trashCommentOptional")}
          placeholder={t("header.commentForTheAgentOptional")}
          rows={4}
          value={message}
          disabled={trash.isPending || request.current !== null}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          className="mt-4 w-full border border-neutral-300 bg-transparent p-2 text-sm max-md:text-md dark:border-neutral-700"
        />
        {trash.error && (
          <p role="alert" className="mt-2 text-sm text-red-600">
            {trash.error.message}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" disabled={trash.isPending} onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={trash.isPending || (copy && (loading || !!loadError))}
          >
            {trash.isPending
              ? t("header.trashing")
              : trash.error
                ? t("header.retryTrash")
                : t("header.trash")}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
export function DocHeader({
  detail,
  version = detail.versions.at(-1) ?? null,
  selectedVersion = version?.seq ?? null,
  onSelectVersion,
  detailsRequest,
  onJumpRef,
  commenting,
  commentingLocked,
  onToggleCommenting,
  captureRef,
  discussionVisible,
  discussionLocked,
  onToggleDiscussion,
  onOpenCommandPalette,
  reviewVersion,
  onRequestReview,
}: {
  detail: DocDetail;
  version?: DocVersion | null;
  selectedVersion?: number | null;
  onSelectVersion?: (seq: number | null) => void;
  detailsRequest?: number;
  onJumpRef?: (reference: MessageRef) => void;
  commenting?: boolean;
  commentingLocked?: boolean;
  onToggleCommenting?: () => void;
  captureRef?: Ref<HTMLDivElement>;
  discussionVisible?: boolean;
  discussionLocked?: boolean;
  onToggleDiscussion?: () => void;
  onOpenCommandPalette?: () => void;
  reviewVersion?: number;
  onRequestReview?: () => void;
}) {
  const { t } = useTranslation();
  const { chrome } = useDocUI();
  const mobile = useIsMobile();
  detail = useOptimisticDoc(detail);
  const docApi = useDocClient();
  const qc = useQueryClient();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const details = useRef<HTMLDivElement>(null);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  usePopoverFocus(detailsOpen, details, detailsTrigger);
  useEffect(() => {
    if (detailsRequest) setDetailsOpen(true);
  }, [detailsRequest]);
  useEscape(detailsOpen, () => setDetailsOpen(false));
  const [title, setTitle] = useState<string | null>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const titleButton = useRef<HTMLButtonElement>(null);
  const editingTitle = title !== null;
  useEffect(() => {
    if (detailsOpen) (editingTitle ? titleInput : titleButton).current?.focus();
  }, [editingTitle, detailsOpen]);
  const [notice, setNotice] = useState<Omit<NotificationProps, "onDismiss"> | null>(null);
  const restoreKey = useRef<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["doc", detail.id] });
    void qc.invalidateQueries({ queryKey: ["docs"] });
  };
  const edit = useMutation({
    mutationFn: () => docApi.edit(detail.id, { title: title ?? "" }),
    onSuccess: () => {
      setTitle(null);
      refresh();
    },
  });
  const restore = useMutation({
    mutationFn: () => {
      restoreKey.current ??= crypto.randomUUID();
      return docApi.lifecycle(detail.id, {
        event: "restored",
        operationKey: restoreKey.current,
      });
    },
    onSuccess: () => {
      restoreKey.current = null;
      refresh();
      setNotice({
        title: t("header.docRestored"),
        message: t("header.anAgentCanRegisterANewListener"),
        tone: "success",
      });
    },
  });
  const error = edit.error ?? restore.error;
  const latest = detail.versions.at(-1);
  const workingThreads = detail.threads.filter((thread) => thread.claim);
  const workingAgents = [...new Set(workingThreads.map((thread) => thread.claim!.sessionId))];
  const workingDescription = `${t("header.onThreadPlural", { agents: t("header.workingAgent", { count: workingAgents.length }), count: workingThreads.length })}\n${workingAgents
    .map(
      (id) =>
        (detail.agentLabels && Object.hasOwn(detail.agentLabels, id) && detail.agentLabels[id]) ||
        id,
    )
    .join(", ")}`;
  const pageHistory = detail.kind === "page" && onSelectVersion && (!mobile || detailsOpen) && (
    <label className="flex items-center gap-1 px-2 text-xs max-md:flex-col max-md:items-stretch max-md:px-0">
      {t("version.history")}
      <select
        className="min-w-0 max-md:h-9 max-md:w-full max-md:truncate max-md:rounded max-md:border max-md:border-neutral-300 max-md:px-2 dark:max-md:border-neutral-700"
        aria-label={t("version.pageHistory")}
        value={selectedVersion ?? ""}
        onChange={(e) => {
          onSelectVersion(e.target.value ? Number(e.target.value) : null);
          setDetailsOpen(false);
        }}
      >
        <option value="">{t("version.currentPage")}</option>
        {detail.versions.toReversed().map((v) => (
          <option key={v.seq} value={v.seq}>
            v{v.seq}
            {v.label && ` · ${v.label}`} ·{" "}
            {v.publishedBy.sessionId
              ? (detail.agentLabels?.[v.publishedBy.sessionId] ?? v.publishedBy.sessionId)
              : t("version.owner")}{" "}
            · {new Date(v.publishedAt).toLocaleString(getLanguageTag())}
          </option>
        ))}
      </select>
    </label>
  );
  const separateView = chrome?.separateViewHref && (
    <a
      href={chrome.separateViewHref}
      target="_blank"
      rel="noreferrer"
      title={t("common.openSeparately")}
      aria-label={t("common.openSeparately")}
      className="inline-flex h-[calc(1.75rem-2px)] w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent text-neutral-600 transition-colors hover:border-neutral-400 focus-visible:outline-2 focus-visible:outline-primary-500 max-md:h-auto max-md:min-h-9 max-md:w-full max-md:justify-start max-md:gap-2 max-md:px-2 max-md:text-xs max-md:font-medium dark:text-neutral-300 dark:hover:border-neutral-500"
    >
      <StrokeIcon className="size-4">
        <path d="M14 4h6v6M20 4l-9 9" />
        <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
      </StrokeIcon>
      {mobile && t("common.openSeparately")}
    </a>
  );
  const review = reviewVersion !== undefined && onRequestReview && (
    <RequestReviewButton
      docId={detail.id}
      review={
        detail.ownerReviews?.find((r) => r.versionId === `${detail.id}@${reviewVersion}`)?.taskId
      }
      seq={reviewVersion}
      onClick={() => {
        setDetailsOpen(false);
        onRequestReview();
      }}
    />
  );
  const commands = onOpenCommandPalette && (
    <CommandPaletteButton
      onClick={() => {
        setDetailsOpen(false);
        onOpenCommandPalette();
      }}
    />
  );
  const header = chrome?.header ?? ((children) => <WorkspaceHeader>{children}</WorkspaceHeader>);
  return header(
    <>
      {!mobile && <DocKindIcon kind={detail.kind} />}
      <div className="flex min-w-0 items-center self-stretch max-md:min-w-12 max-md:flex-1">
        <DocTitleCard detail={detail} mobile={mobile} />
        {!mobile && pageHistory}
        {!mobile && onSelectVersion && detail.kind !== "page" && (
          <div className="flex shrink-0 self-stretch">
            <DocVersionSelect
              versions={detail.versions}
              selected={selectedVersion}
              onChange={onSelectVersion}
            />
            <DocOpenLatest
              latest={latest?.seq}
              selected={selectedVersion}
              onOpen={onSelectVersion}
              className="ml-2 self-center"
            />
          </div>
        )}
      </div>
      {mobile && onSelectVersion && (
        <DocOpenLatest
          compact
          latest={detail.kind === "page" ? null : latest?.seq}
          selected={selectedVersion}
          onOpen={onSelectVersion}
        />
      )}
      {detail.state === "trashed" && (
        <span className="shrink-0 rounded border border-warning-600/30 bg-warning-50 px-1.5 py-0.5 text-2xs font-medium text-warning-800 dark:border-warning-400/30 dark:bg-warning-400/10 dark:text-warning-300">
          {t("common.trashed")}
        </span>
      )}
      {!mobile && <div className="min-w-0 flex-1" />}
      {!mobile && separateView}
      {!mobile && review}
      {onToggleDiscussion && (
        <div className="flex shrink-0 items-center max-md:hidden">
          <DocSendComments detail={detail} visible={!discussionVisible} />
          {workingThreads.length > 0 && (
            <span
              role="img"
              aria-label={workingDescription}
              title={workingDescription}
              data-agent-working
              className="mr-2 flex size-7 shrink-0 items-center justify-center text-(--agent)"
            >
              <StrokeIcon className="r3-agent-robot size-4">
                <g className="r3-agent-bob">
                  <g className="r3-agent-tilt">
                    <path d="M3 11v6M21 11v6" />
                    <path className="r3-agent-antenna" d="M12 3v3M9 3h3" />
                    <rect x="6" y="6" width="12" height="14" rx="3" />
                    <g className="r3-agent-glance">
                      <g className="r3-agent-blink">
                        <path d="M9 11v2M15 11v2" />
                      </g>
                    </g>
                    <path d="M10 16h4" />
                  </g>
                </g>
              </StrokeIcon>
            </span>
          )}
          <DocDiscussionToggle
            disabled={discussionLocked}
            docId={detail.id}
            threads={detail.threads}
            visible={!!discussionVisible}
            onToggle={onToggleDiscussion}
          />
        </div>
      )}
      <DocAgentsButton delivery={detail.delivery} />
      {onToggleCommenting && (!mobile || detail.state === "active") && (
        <Button
          disabled={commentingLocked}
          variant={commenting ? "primary-outline" : "nav"}
          className="h-[calc(1.75rem-2px)] w-7 shrink-0 justify-center p-0! max-md:size-9"
          data-tour="comment-mode"
          aria-label={commenting ? t("header.exitCommentMode") : t("header.commentMode")}
          title={commenting ? t("header.exitCommentModeC") : t("header.commentModeC")}
          aria-pressed={commenting}
          onClick={onToggleCommenting}
        >
          <StrokeIcon className="size-4">
            <path d="M4 8V4h4M12 4h4v4M4 12v4h4" />
            <path d="m10 10 4 11 2-5 5-2-11-4Z" />
          </StrokeIcon>
        </Button>
      )}
      {detail.kind === "html" && captureRef && (
        <div
          ref={captureRef}
          data-preview-capture-slot
          className="relative shrink-0 empty:hidden"
        />
      )}
      {!mobile && commands}
      <MoreActionsButton
        ref={detailsTrigger}
        data-tour="details"
        aria-label={t("header.docDetailsAndActions")}
        title={t("header.docDetailsAndActions")}
        aria-expanded={detailsOpen}
        onClick={() => setDetailsOpen(!detailsOpen)}
      />
      {detailsOpen && (
        <button
          type="button"
          aria-label={t("header.closeDocDetails")}
          onClick={() => setDetailsOpen(false)}
          className="fixed inset-0 z-40 cursor-default"
        />
      )}
      <div
        ref={details}
        role="dialog"
        hidden={!detailsOpen}
        aria-label={t("header.docDetails")}
        className="absolute right-2 top-full z-50 mt-1 max-h-[calc(100dvh-4rem)] w-96 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg [overflow-wrap:anywhere] border border-neutral-300 bg-white p-3 text-neutral-900 r3-popover dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
      >
        {mobile && (separateView || review || commands) && (
          <div className="mb-3 flex flex-col border-b border-neutral-200 pb-3 dark:border-neutral-800">
            {separateView}
            {review}
            {commands}
          </div>
        )}
        {chrome?.actions && (
          <section className="mb-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
            {chrome.actions(() => setDetailsOpen(false))}
          </section>
        )}
        <section className="mb-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
          {title === null ? (
            <Button
              ref={titleButton}
              disabled={detail.state !== "active"}
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                edit.reset();
                setTitle(detail.title ?? "");
              }}
            >
              {t("header.editTitle")}
            </Button>
          ) : (
            <form
              className="flex flex-col gap-2"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  if (!edit.isPending) {
                    setTitle(null);
                  }
                }
              }}
              onSubmit={(event) => {
                event.preventDefault();
                if (detail.state === "active") edit.mutate();
              }}
            >
              <input
                ref={titleInput}
                aria-label={t("header.docTitle")}
                className="min-w-0 flex-1 rounded border border-neutral-300 bg-transparent px-2 text-sm max-md:text-md dark:border-neutral-700"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={detail.state !== "active" || edit.isPending}
              />
              <div className="flex justify-end gap-1">
                <Button type="submit" disabled={detail.state !== "active" || edit.isPending}>
                  {t("common.save")}
                </Button>
                <Button
                  type="button"
                  disabled={detail.state !== "active" || edit.isPending}
                  onClick={() => setTitle(null)}
                >
                  {t("common.cancel")}
                </Button>
              </div>
            </form>
          )}
        </section>
        {mobile && detailsOpen && pageHistory && (
          <section className="mb-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
            {pageHistory}
          </section>
        )}
        {mobile && detailsOpen && onSelectVersion && detail.kind !== "page" && (
          <section className="mb-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-xs font-medium text-neutral-500">{t("header.version")}</h2>
              <DocOpenLatest
                latest={latest?.seq}
                selected={selectedVersion}
                onOpen={(seq) => {
                  onSelectVersion(seq);
                  setDetailsOpen(false);
                }}
              />
            </div>
            <DocVersionSelect
              versions={detail.versions}
              selected={selectedVersion}
              inline
              onChange={(seq) => {
                onSelectVersion(seq);
                setDetailsOpen(false);
              }}
            />
          </section>
        )}
        {chrome?.settings && (
          <Button
            variant="ghost"
            className="mb-2 w-full justify-between"
            aria-haspopup="dialog"
            onClick={() => {
              setDetailsOpen(false);
              setSettingsOpen(true);
            }}
          >
            {t("settings.title")}
            <StrokeIcon className="size-4">
              <path d="m9 6 6 6-6 6" />
            </StrokeIcon>
          </Button>
        )}
        <DocPreviewSecurity />
        <section
          aria-label={t("header.storageUsed")}
          className="mb-3 border-b border-neutral-200 pb-3 text-xs dark:border-neutral-800"
        >
          <h2 className="mb-2 font-medium text-neutral-500">{t("header.storageUsed")}</h2>
          <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1">
            <dt>{t("header.total")}</dt>
            <dd
              className="text-right tabular-nums"
              title={`${detail.storage.totalBytes.toLocaleString(getLanguageTag())} bytes`}
            >
              {formatBytes(detail.storage.totalBytes)}
            </dd>
            {latest && (
              <>
                <dt>
                  {t("header.latestVersion")}
                  {latest.seq}
                </dt>
                <dd
                  className="text-right tabular-nums"
                  title={`${detail.storage.latestVersionBytes.toLocaleString(getLanguageTag())} bytes`}
                >
                  {formatBytes(detail.storage.latestVersionBytes)}
                </dd>
              </>
            )}
          </dl>
          <p className="mt-2 text-neutral-500 dark:text-neutral-400">
            {t("header.publishedContentIncludingRetainedRenderingsSharedBytes")}
          </p>
        </section>
        {version?.summary && (
          <section className="mb-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
            <h2 className="mb-2 text-xs font-medium text-neutral-500">
              {t("common.descriptionVersion", { version_seq: version.seq })}
            </h2>
            <MessageProse
              source={version.summary}
              onJumpRef={
                onJumpRef &&
                ((reference) => {
                  setDetailsOpen(false);
                  onJumpRef(reference);
                })
              }
            />
          </section>
        )}
        <details className="mt-1 text-xs text-neutral-500">
          <summary className="cursor-pointer">{t("header.details")}</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-neutral-500">
            <CopyMeta hint={t("header.copyDocId")} value={detail.id}>
              {detail.id}
            </CopyMeta>
            {detail.createdBy.role === "agent" && (
              <CopyMeta hint={t("header.copyPublisherSession")} value={detail.createdBy.sessionId}>
                {t("header.publisher")}
                <AgentName id={detail.createdBy.sessionId} labels={detail.agentLabels} />
              </CopyMeta>
            )}
            {Object.entries(detail.meta).map(([key, value]) => (
              <CopyMeta key={key} hint={t("header.copy", { key })} value={value}>
                {key}: {value}
              </CopyMeta>
            ))}
          </div>
        </details>
        {detail.events.length > 0 && (
          <details className="mt-2 text-xs text-neutral-500">
            <summary className="cursor-pointer">
              {t("common.lifecycleHistory", { detail_events_length: detail.events.length })}
            </summary>
            <ol className="mt-2 space-y-2">
              {detail.events.map((event) => (
                <li
                  key={event.id}
                  className="border-l-2 border-neutral-200 pl-2 dark:border-neutral-700"
                >
                  <div>
                    {event.event === "trashed" ? t("common.trashed") : t("common.restored")} ·{" "}
                    <time dateTime={event.createdAt}>
                      {new Date(event.createdAt).toLocaleString(getLanguageTag())}
                    </time>
                  </div>
                  {event.comment && (
                    <DocHistoryComment
                      comment={event.comment}
                      readOnly={detail.state === "trashed"}
                    />
                  )}
                </li>
              ))}
            </ol>
          </details>
        )}
        <div className="mt-3 border-t border-neutral-200 pt-2 dark:border-neutral-800">
          {detail.state === "active" ? (
            <Button
              variant="ghost"
              className="w-full justify-start"
              onClick={() => {
                setDetailsOpen(false);
                setTrashOpen(true);
              }}
            >
              {t("common.trashDoc")}
            </Button>
          ) : (
            <Button
              variant="ghost"
              className="w-full justify-start"
              disabled={restore.isPending}
              onClick={() => {
                setDetailsOpen(false);
                restore.mutate();
              }}
            >
              {t("header.restoreDoc")}
            </Button>
          )}
          {detail.state === "trashed" && (
            <Button
              variant="ghost"
              className="w-full justify-start text-danger-600!"
              onClick={() => {
                setDetailsOpen(false);
                setDeleteOpen(true);
              }}
            >
              {t("common.deleteDoc")}
            </Button>
          )}
        </div>
      </div>
      {notice && <Notification {...notice} onDismiss={() => setNotice(null)} />}
      {error && (
        <Notification
          title={t("header.couldNotUpdateDoc")}
          message={error.message}
          tone="error"
          onDismiss={() => {
            edit.reset();
            restore.reset();
          }}
        />
      )}
      {settingsOpen &&
        chrome?.settings?.({ onClose: () => setSettingsOpen(false), trigger: detailsTrigger })}
      {deleteOpen && (
        <DocActionDialog
          items={[detail]}
          action="delete"
          onClose={() => {
            setDeleteOpen(false);
            detailsTrigger.current?.focus();
          }}
          onDone={(results) => {
            setDeleteOpen(false);
            const failure = results.find((result) => result.state === "failed");
            if (failure)
              setNotice({
                title: t("header.couldNotDeleteDoc"),
                message: failure.warning,
                tone: "error",
              });
            else chrome?.onDeleted?.();
          }}
        />
      )}
      {trashOpen && (
        <DocTrashDialog
          detail={detail}
          openCopy={(id) => chrome?.onOpenDoc?.(id, `/${encodeURIComponent(id)}`)}
          onCancel={() => setTrashOpen(false)}
          onDone={(text) => {
            setTrashOpen(false);
            setNotice(text);
          }}
        />
      )}
    </>,
  );
}
