import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { AgentSession, Page, Role, Task } from "../../../shared/contracts.ts";
import type { DocDetail } from "../../../shared/docs.ts";
import { call } from "../../api.ts";
import { parseAssignment } from "../../task-assignment.tsx";
import { useTranslation } from "../i18n.ts";
import { Button, StrokeIcon } from "../ui.tsx";
import { HeaderIconButton } from "./WorkspaceHeader.tsx";

export function ReviewIcon({ className = "size-4" }: { className?: string }) {
  return (
    <StrokeIcon className={className}>
      <path d="M9 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-3" />
      <rect x="9" y="2.5" width="6" height="3" rx="1" />
      <path d="m9 13 2 2 4-4" />
    </StrokeIcon>
  );
}

export function RequestReviewButton({
  seq,
  docId,
  review,
  onClick,
}: {
  seq: number;
  docId: string;
  review?: string;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const [opened, setOpened] = useState<string | null>(null);
  const label = t(review ? "agents.openApproval" : "agents.requestReview", { seq });
  return (
    <>
      <HeaderIconButton
        mobileMenu
        title={label}
        aria-label={label}
        onClick={() => {
          if (review) setOpened(review);
          else onClick();
        }}
      >
        {review ? (
          <ReviewIcon className="size-4 text-(--accent)" />
        ) : (
          <StrokeIcon className="size-4">
            <rect x="4" y="4" width="16" height="17" rx="2" />
            <path d="M9 4V2h6v2M8 12h8m-4-4v8" />
          </StrokeIcon>
        )}
      </HeaderIconButton>
      {review && opened === review && (
        <ReviewApproval
          key={review}
          docId={docId}
          taskId={review}
          seq={seq}
          close={() => setOpened(null)}
        />
      )}
    </>
  );
}

function ReviewApproval({
  docId,
  taskId,
  seq,
  close,
}: {
  docId: string;
  taskId: string;
  seq: number;
  close: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const key = ["doc-review-task", taskId];
  const task = useQuery({
    queryKey: key,
    queryFn: () => call<Task>("tasks_get", { task_id: taskId }),
  });
  const approve = useMutation({
    mutationFn: (revision: number) =>
      call("tasks_resolve", {
        task_id: taskId,
        expected_revision: revision,
        operation_key: crypto.randomUUID(),
        comment: `Approved v${seq} of ${docId}.`,
      }),
    onSuccess: close,
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["doc", docId] }),
        qc.invalidateQueries({ queryKey: key }),
      ]),
  });
  return (
    <dialog
      ref={dialog}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault();
        if (!approve.isPending) close();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-(--border-control) bg-(--bg-overlay) p-5 text-(--text) r3-modal backdrop:bg-black/40"
    >
      <h2 id={heading} className="flex items-center gap-2 font-semibold">
        <ReviewIcon />
        {t("agents.reviewVersion", { seq })}
      </h2>
      {task.data && (
        <div className="my-4">
          <p className="font-medium">{task.data.title}</p>
          <p className="mt-2 max-h-[45vh] overflow-y-auto whitespace-pre-wrap break-words text-sm text-(--text-secondary)">
            {task.data.body}
          </p>
        </div>
      )}
      {(task.error || approve.error) && (
        <p role="alert" className="text-sm text-(--danger)">
          {(task.error ?? approve.error)?.message}
        </p>
      )}
      <div className="mt-4 flex items-center gap-2">
        <a
          className="mr-auto text-sm text-(--accent)"
          target="_top"
          href={`/t/${encodeURIComponent(taskId)}`}
        >
          {taskId}
        </a>
        <Button disabled={approve.isPending} onClick={close}>
          {t("common.close")}
        </Button>
        <Button
          variant="primary"
          disabled={
            approve.isPending ||
            !task.data ||
            task.data.assignee?.kind !== "owner" ||
            !!task.data.closed_at ||
            task.data.blocked
          }
          onClick={() => task.data && approve.mutate(task.data.revision)}
        >
          {t("agents.approve")}
        </Button>
      </div>
    </dialog>
  );
}

const field =
  "mt-1 w-full rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 text-sm outline-none focus:border-primary-500 max-md:text-md dark:border-neutral-700 dark:focus:border-primary-400";
const fieldLabel = "block text-xs font-medium text-neutral-600 dark:text-neutral-300";

export function ReviewRequestDialog({
  doc,
  initial,
  close,
}: {
  doc: DocDetail;
  initial?: number;
  close: () => void;
}) {
  const qc = useQueryClient();
  const ids = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const question = useRef<HTMLTextAreaElement>(null);
  const [seq, setSeq] = useState(initial ?? doc.latestVersion?.seq),
    [body, setBody] = useState(""),
    [roles, setRoles] = useState<Role[]>([]),
    [sessions, setSessions] = useState<AgentSession[]>([]),
    [assignee, setAssignee] = useState(""),
    [created, setCreated] = useState<Task | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    key = useRef(crypto.randomUUID());
  useEffect(() => {
    dialog.current?.showModal();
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
      setCreated(
        await call<Task>("tasks_create", {
          operation_key: key.current,
          review_version_id: `${doc.id}@${seq}`,
          title: `Review ${doc.title ?? "Untitled document"} v${seq}`,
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
      ref={dialog}
      aria-labelledby={`${ids}-title`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-neutral-300 bg-white p-5 text-neutral-900 r3-modal backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-600 dark:bg-primary-400/10 dark:text-primary-300">
          <ReviewIcon />
        </span>
        <div className="min-w-0">
          <h2 id={`${ids}-title`} className="font-semibold">
            {created ? "Review requested" : "Request review"}
          </h2>
          <p className="mt-0.5 truncate text-sm text-neutral-500">
            {doc.title || "Untitled document"}
          </p>
        </div>
      </div>
      {created && taskHref ? (
        <>
          <p className="mt-4 text-sm text-neutral-600 dark:text-neutral-300">
            Created review task{" "}
            <span className="font-mono text-xs text-neutral-500">{created.id}</span> for v{seq}.
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <Button type="button" onClick={close}>
              Close
            </Button>
            <a
              target="_top"
              href={taskHref}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary-600 px-2.5 py-1 text-xs font-medium text-white no-underline hover:bg-primary-500 max-md:min-h-9"
            >
              Open task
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
          <div className="grid grid-cols-[6rem_1fr] gap-3">
            <label className={fieldLabel}>
              Version
              <select
                className={field}
                value={seq}
                disabled={busy}
                onChange={(e) => setSeq(Number(e.target.value))}
              >
                {doc.versions.toReversed().map((v) => (
                  <option key={v.seq} value={v.seq}>
                    v{v.seq}
                    {v.label && ` · ${v.label}`}
                  </option>
                ))}
              </select>
            </label>
            <label className={fieldLabel}>
              Assign to
              <select
                className={field}
                value={assignee}
                disabled={busy}
                onChange={(e) => setAssignee(e.target.value)}
              >
                <option value="">Unassigned</option>
                <option value="owner:owner">Owner</option>
                {roles.length > 0 && (
                  <optgroup label="Roles">
                    {roles.map((r) => (
                      <option key={r.id} value={`role:${r.id}`}>
                        {r.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {sessions.length > 0 && (
                  <optgroup label="Sessions">
                    {sessions.map((s) => (
                      <option key={s.id} value={`session:${s.id}`}>
                        {s.label ?? s.id}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
          </div>
          <label className={fieldLabel}>
            What should the reviewer look at?
            <textarea
              ref={question}
              required
              rows={4}
              value={body}
              disabled={busy}
              placeholder="e.g. Check the migration plan for data-loss risks"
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
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy || !seq || !body.trim()}>
              {busy ? "Requesting…" : "Request review"}
            </Button>
          </div>
        </form>
      )}
    </dialog>
  );
}
