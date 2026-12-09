import { useEffect, useId, useRef, useState } from "react";
import type { ArtifactDetail } from "../../../shared/artifacts.ts";
import type { AgentSession, Page, Role, Task } from "../../../shared/contracts.ts";
import { call } from "../../api.ts";
import { parseAssignment } from "../../task-assignment.tsx";
import { Button, StrokeIcon } from "../ui.tsx";

export function ReviewIcon({ className = "size-4" }: { className?: string }) {
  return (
    <StrokeIcon className={className}>
      <path d="M9 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-3" />
      <rect x="9" y="2.5" width="6" height="3" rx="1" />
      <path d="m9 13 2 2 4-4" />
    </StrokeIcon>
  );
}

export function RequestReviewButton({ seq, onClick }: { seq: number; onClick: () => void }) {
  return (
    <Button
      variant="nav"
      className="mr-1 h-[calc(1.75rem-2px)] shrink-0 max-md:size-9 max-md:justify-center max-md:p-0!"
      title={`Request review of v${seq}`}
      aria-label={`Request review of v${seq}`}
      onClick={onClick}
    >
      <ReviewIcon />
      <span className="max-md:hidden">Request review</span>
    </Button>
  );
}

const field =
  "mt-1 w-full rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 text-sm outline-none focus:border-primary-500 max-md:text-base dark:border-neutral-700 dark:focus:border-primary-400";
const fieldLabel = "block text-xs font-medium text-neutral-600 dark:text-neutral-300";

export function ReviewRequestDialog({
  doc,
  initial,
  close,
}: {
  doc: ArtifactDetail;
  initial?: number;
  close: () => void;
}) {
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
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const taskHref =
    created &&
    `/?view=tasks&task=${encodeURIComponent(created.id)}&project=${encodeURIComponent(created.project_id)}`;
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
