import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { AgentSession, Page, Role, Task, TaskContext } from "../../../shared/contracts.ts";
import type { DocDetail, DocReview } from "../../../shared/docs.ts";
import { call } from "../../api.ts";
import { syncOpenPage } from "../../page-sync.ts";
import { parseAssignment } from "../../task-assignment.tsx";
import { getLanguageTag, useTranslation } from "../i18n.ts";
import { suspendKeys } from "../keys.ts";
import { Button } from "../ui.tsx";
import { ReviewIcon, reviewState } from "./ReviewIcon.tsx";
import { HeaderIconButton } from "./WorkspaceHeader.tsx";

export function RequestReviewButton({
  onViewCurrent,
  docId,
  reviews,
  mobileMenu,
  onClick,
}: {
  onViewCurrent?: () => void;
  docId: string;
  reviews: DocReview[];
  mobileMenu: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const state = reviewState(reviews);
  const assignees = new Set(
    reviews
      .filter((review) => review.status === "open" && review.assignee.kind !== "owner")
      .map((review) => review.label || review.assignee.id),
  );
  function label() {
    if (state === "request") return t("agents.request");
    if (state === "approved") return t("agents.approvedByYou");
    if (!assignees.size) return t("agents.awaitingApproval");
    const names = state === "pending" ? [t("agents.you"), ...assignees] : assignees;
    return t(state === "pending" ? "agents.sharedReview" : "agents.assignedReview", {
      names: new Intl.ListFormat(getLanguageTag()).format(names),
    });
  }
  const title = label();
  useEffect(() => {
    if (state === "request") setOpen(false);
  }, [state]);
  return (
    <>
      <HeaderIconButton
        mobileMenu={mobileMenu}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        className={state === "pending" ? "bg-(--accent-surface)!" : undefined}
        onClick={state === "request" ? onClick : () => setOpen(true)}
      >
        <ReviewIcon state={state} />
      </HeaderIconButton>
      {open && state !== "request" && (
        <ReviewDetails
          docId={docId}
          reviews={reviews}
          state={state}
          onViewCurrent={onViewCurrent}
          close={() => setOpen(false)}
          request={() => {
            setOpen(false);
            onClick();
          }}
        />
      )}
    </>
  );
}

function showReviewDialog(node: HTMLDialogElement | null) {
  if (!node) return;
  const resume = suspendKeys();
  node.showModal();
  return () => {
    node.close();
    resume();
  };
}

function ReviewDetails({
  docId,
  reviews,
  state,
  onViewCurrent,
  close,
  request,
}: {
  docId: string;
  reviews: DocReview[];
  state: "pending" | "agent" | "approved";
  onViewCurrent?: () => void;
  close: () => void;
  request: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const heading = useId();
  const approve = useMutation({
    mutationFn: async (task: Task) => {
      await syncOpenPage(docId);
      return call("tasks_resolve", {
        task_id: task.id,
        expected_revision: task.revision,
        approve_doc_id: docId,
        operation_key: crypto.randomUUID(),
        comment: t("agents.approvalComment", { docId }),
      });
    },
    onSuccess: close,
    onSettled: () => qc.invalidateQueries({ queryKey: ["doc", docId] }),
  });
  const rank = (review: DocReview) =>
    review.status === "approved" ? 2 : review.assignee.kind === "owner" ? 0 : 1;
  return (
    <dialog
      ref={showReviewDialog}
      onKeyDown={(event) => event.stopPropagation()}
      aria-labelledby={heading}
      onClick={(event) => {
        if (event.target !== event.currentTarget || approve.isPending) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < left ||
          event.clientX > right ||
          event.clientY < top ||
          event.clientY > bottom
        )
          close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (!approve.isPending) close();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-auto rounded-xl border border-(--border-control) bg-(--bg-overlay) p-5 text-(--text) [overflow-wrap:anywhere] r3-modal backdrop:bg-black/40"
    >
      <h2 id={heading} className="flex items-center gap-2 font-semibold">
        <ReviewIcon state={state} />
        {t(
          state === "pending"
            ? "agents.reviewDocument"
            : state === "agent"
              ? "agents.agentReview"
              : "agents.approvedByYou",
        )}
      </h2>
      {state !== "pending" && (
        <p className="mt-2 text-sm text-(--text-secondary)">
          {t(state === "agent" ? "agents.noAction" : "agents.approvalScope")}
        </p>
      )}
      {state === "pending" && onViewCurrent && (
        <p className="mt-2 text-sm text-(--text-secondary)">{t("agents.viewBeforeApproval")}</p>
      )}
      <ul className="my-4 max-h-[55dvh] divide-y divide-(--border) overflow-y-auto border-y border-(--border)">
        {reviews
          .toSorted((a, b) => rank(a) - rank(b))
          .map((review) => (
            <ReviewRow
              key={review.taskId}
              docId={docId}
              review={review}
              busy={approve.isPending}
              approve={onViewCurrent ? undefined : approve.mutate}
            />
          ))}
      </ul>
      {approve.error && (
        <p role="alert" className="mb-4 text-sm text-(--danger)">
          {approve.error.message}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={approve.isPending} onClick={close}>
          {t("common.close")}
        </Button>
        {state === "pending" && onViewCurrent && (
          <Button
            variant="primary"
            onClick={() => {
              close();
              onViewCurrent();
            }}
          >
            {t("agents.viewCurrent")}
          </Button>
        )}
        {state !== "pending" && (
          <Button variant="primary" disabled={approve.isPending} onClick={request}>
            {t(
              reviews.some((r) => r.status === "approved")
                ? "agents.requestAgain"
                : "agents.request",
            )}
          </Button>
        )}
      </div>
    </dialog>
  );
}

function ReviewRow({
  review,
  docId,
  busy,
  approve,
}: {
  review: DocReview;
  docId: string;
  busy: boolean;
  approve?: (task: Task) => void;
}) {
  const { t } = useTranslation();
  const { taskId, assignee } = review;
  const taskLink = useId();
  const state = reviewState([review]);
  const { data, error, isFetching } = useQuery({
    queryKey: ["doc", docId, "review", taskId],
    queryFn: () => call<TaskContext>("tasks_context", { task_id: taskId }),
    enabled: review.status === "open",
  });
  const task = data?.task;
  const latestComment = data?.comments.items.at(-1);
  const changed =
    task &&
    (task.closed_at ||
      task.assignee?.kind !== assignee.kind ||
      task.assignee.id !== assignee.id ||
      !task.labels.includes("review"));
  const surface =
    state === "pending"
      ? "bg-(--accent-surface)"
      : state === "agent"
        ? "bg-[#7151bb]/10 dark:bg-[#b6a0ff]/10"
        : "bg-(--success-surface)";
  return (
    <li className="flex items-start gap-3 py-3 text-sm">
      <span className={`grid size-8 shrink-0 place-items-center rounded-lg ${surface}`}>
        <ReviewIcon state={state} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <strong className="font-semibold">
            {assignee.kind === "owner"
              ? t("agents.you")
              : t(assignee.kind === "role" ? "agents.reviewRole" : "agents.reviewAgent", {
                  name: review.label || assignee.id,
                })}
          </strong>
          <a
            id={taskLink}
            className="text-xs text-(--accent) hover:underline"
            target="_top"
            href={`/t/${encodeURIComponent(taskId)}`}
          >
            {taskId}
          </a>
        </div>
        {state === "approved" ? (
          <p className="text-(--text-secondary)">{t("agents.approved")}</p>
        ) : error || changed ? (
          <p role="alert" className="text-(--danger)">
            {error?.message ?? t("agents.reviewChanged")}
          </p>
        ) : task ? (
          <>
            <p className="font-medium">{task.title}</p>
            <p className="mt-1 whitespace-pre-wrap text-(--text-secondary)">{task.body}</p>
            {latestComment && (
              <div className="mt-2 border-l-2 border-(--border) pl-2">
                <p className="text-xs text-(--text-secondary)">
                  {t("agents.latestComment", { name: latestComment.operator_name })}
                </p>
                <p className="whitespace-pre-wrap">{latestComment.body}</p>
              </div>
            )}
            {task.blocked && <p className="mt-2 text-(--warning)">{t("agents.reviewBlocked")}</p>}
            {state === "pending" && approve && (
              <Button
                aria-describedby={taskLink}
                className="mt-3"
                variant="primary"
                disabled={busy || isFetching || task.blocked}
                onClick={() => approve(task)}
              >
                {t("agents.approve")}
              </Button>
            )}
          </>
        ) : (
          <p role="status" className="text-(--text-secondary)">
            {t("common.loading")}
          </p>
        )}
      </div>
    </li>
  );
}

const field =
  "mt-1 w-full rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 text-sm outline-none focus:border-primary-500 max-md:text-md dark:border-neutral-700 dark:focus:border-primary-400";
const fieldLabel = "block text-xs font-medium text-neutral-600 dark:text-neutral-300";

export function ReviewRequestDialog({
  doc,
  close,
}: {
  doc: Pick<DocDetail, "id" | "title">;
  close: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ids = useId();
  const question = useRef<HTMLTextAreaElement>(null);
  const [body, setBody] = useState(""),
    [roles, setRoles] = useState<Role[]>([]),
    [sessions, setSessions] = useState<AgentSession[]>([]),
    [assignee, setAssignee] = useState(""),
    [created, setCreated] = useState<Task | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    key = useRef(crypto.randomUUID());
  useEffect(() => {
    question.current?.focus();
  }, []);
  useEffect(() => {
    let live = true;
    void Promise.all([
      call<Role[]>("roles_list"),
      call<Page<AgentSession>>("sessions_list", { limit: 100 }),
    ])
      .then(([r, s]) => {
        if (live) {
          setRoles(r);
          setSessions(s.items);
        }
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, []);
  async function submit() {
    setBusy(true);
    setError("");
    try {
      await syncOpenPage(doc.id);
      setCreated(
        await call<Task>("tasks_create", {
          operation_key: key.current,
          review_doc_id: doc.id,
          title: t("agents.reviewTitle", { title: doc.title || t("agents.untitledDocument") }),
          body,
          assignee: parseAssignment(assignee),
        }),
      );
      void qc.invalidateQueries({ queryKey: ["doc", doc.id] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const taskHref = created && `/t/${encodeURIComponent(created.id)}`;
  return (
    <dialog
      ref={showReviewDialog}
      onKeyDown={(event) => event.stopPropagation()}
      aria-labelledby={`${ids}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-neutral-300 bg-white p-5 text-neutral-900 r3-modal backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-600 dark:bg-primary-400/10 dark:text-primary-300">
          <ReviewIcon state="request" />
        </span>
        <div className="min-w-0">
          <h2 id={`${ids}-title`} className="font-semibold">
            {t(created ? "agents.requested" : "agents.request")}
          </h2>
          <p className="mt-0.5 truncate text-sm text-neutral-500">
            {doc.title || t("agents.untitledDocument")}
          </p>
        </div>
      </div>
      {created && taskHref ? (
        <>
          <p className="mt-4 text-sm text-neutral-600 dark:text-neutral-300">
            {t("agents.taskCreated", { taskId: created.id })}
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" onClick={close}>
              {t("common.close")}
            </Button>
            <a
              target="_top"
              href={taskHref}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary-600 px-2.5 py-1 text-xs font-medium text-white no-underline hover:bg-primary-500 max-md:min-h-9"
            >
              {t("agents.openTask")}
            </a>
          </div>
        </>
      ) : (
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label className={fieldLabel}>
            {t("agents.assignTo")}
            <select
              className={field}
              value={assignee}
              disabled={busy}
              onChange={(e) => setAssignee(e.target.value)}
            >
              <option value="">{t("agents.unassigned")}</option>
              <option value="owner:owner">{t("version.owner")}</option>
              {roles.length > 0 && (
                <optgroup label={t("agents.roles")}>
                  {roles.map((r) => (
                    <option key={r.id} value={`role:${r.id}`}>
                      {r.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {sessions.length > 0 && (
                <optgroup label={t("agents.sessions")}>
                  {sessions.map((s) => (
                    <option key={s.id} value={`session:${s.id}`}>
                      {s.label ?? s.id}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          <label className={fieldLabel}>
            {t("agents.reviewQuestion")}
            <textarea
              ref={question}
              required
              rows={4}
              value={body}
              disabled={busy}
              placeholder={t("agents.reviewExample")}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              className={`${field} resize-y`}
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" disabled={busy} onClick={close}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="primary" disabled={busy || !body.trim()}>
              {t(busy ? "agents.requesting" : "agents.request")}
            </Button>
          </div>
        </form>
      )}
    </dialog>
  );
}
