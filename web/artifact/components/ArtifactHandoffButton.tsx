import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { call } from "../../api.ts";
import { useLive } from "../../live.ts";
import { copyText } from "../clipboard.ts";
import { settleHandoff } from "../handoff-request.ts";
import { Button, ChevronDown, cn, Pill, StrokeIcon, useCopyFlash } from "../ui.tsx";
import type { useArtifactHandoff } from "../useArtifactHandoff.ts";

interface Recipient {
  session_id: string;
  label: string;
  ready: boolean;
  selected: boolean;
  reason: string | null;
  availability: string;
}
interface Delivery {
  batch_id: string;
  event?: string;
  error?: string;
  session_id: string;
  state: string;
}
export function ArtifactHandoffButton({
  handoff,
  active = true,
}: {
  handoff: ReturnType<typeof useArtifactHandoff>;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        data-artifact-handoff
        variant="primary"
        disabled={!active}
        onClick={() => setOpen(true)}
      >
        <SendIcon className="size-3.5" />
        Send to agents
      </Button>
      {open && active && <Picker handoff={handoff} close={() => setOpen(false)} />}
    </>
  );
}
export function SendIcon({ className = "size-4" }: { className?: string }) {
  return (
    <StrokeIcon className={className}>
      <path d="M21 3 10 14" />
      <path d="m21 3-7 18-4-7-7-4 18-7Z" />
    </StrokeIcon>
  );
}
function WatchCommand({ doc }: { doc: string }) {
  const { copied, flash } = useCopyFlash();
  return (
    <Button
      variant="ghost"
      className="shrink-0"
      onClick={() => void copyText(`allgather doc watch ${doc}`).then((ok) => ok && flash())}
    >
      {copied ? "Copied" : "Copy watch command"}
    </Button>
  );
}
function Picker({
  handoff,
  close,
}: {
  handoff: ReturnType<typeof useArtifactHandoff>;
  close: () => void;
}) {
  const doc = handoff.artifactId;
  const titleId = useId();
  const [selection, setSelection] = useState<string[] | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useEffect(() => {
    dialog?.showModal();
    return () => dialog?.close();
  }, [dialog]);
  useEffect(() => () => settleHandoff(doc), [doc]);
  const qc = useQueryClient();
  const options = useQuery({
    queryKey: ["doc-recipients", doc, handoff.version],
    queryFn: () =>
      call<Recipient[]>("docs_recipients", {
        artifact_id: doc,
        version_seq: handoff.version ?? undefined,
      }),
    refetchInterval: 2000,
  });
  const selected = (
    selection ??
    options.data?.filter((r) => r.selected).map((r) => r.session_id) ??
    []
  ).filter((s) => options.data?.some((r) => r.session_id === s && r.ready));
  const labels = Object.fromEntries(options.data?.map((r) => [r.session_id, r.label]) ?? []);
  async function send() {
    setBusy(true);
    try {
      const outcome = await handoff.send(selected);
      if (outcome) settleHandoff(doc, outcome);
      await qc.invalidateQueries({ queryKey: ["doc-deliveries", doc] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const failure = error || options.error?.message;
  return (
    <dialog
      ref={setDialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
      className="m-auto max-h-[85vh] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-neutral-300 bg-white p-5 text-neutral-900 r3-modal backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-primary-600 dark:bg-primary-400/10 dark:text-primary-300">
          <SendIcon />
        </span>
        <div className="min-w-0">
          <h2 id={titleId} className="font-semibold">
            Send to agents
          </h2>
          <p className="mt-0.5 text-sm text-neutral-500">
            {handoff.pending
              ? `${handoff.pending} unsent ${handoff.pending === 1 ? "update" : "updates"} in this discussion`
              : "Nothing new to send"}
          </p>
        </div>
      </div>
      <div className="mt-4">
        {options.isPending ? (
          <p className="rounded-lg border border-dashed border-neutral-300 p-4 text-center text-sm text-neutral-500 dark:border-neutral-700">
            Finding agents…
          </p>
        ) : options.data?.length === 0 ? (
          <p className="rounded-lg border border-dashed border-neutral-300 p-4 text-center text-sm text-neutral-500 dark:border-neutral-700">
            No agent sessions are available. Comments stay in this document.
          </p>
        ) : (
          <ul className="divide-y divide-neutral-200 overflow-hidden rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {options.data?.map((r) => {
              const checked = selected.includes(r.session_id);
              return (
                <li
                  key={r.session_id}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2.5",
                    checked && "bg-primary-50/60 dark:bg-primary-400/5",
                  )}
                >
                  <label
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-3",
                      r.ready ? "cursor-pointer" : "cursor-default",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary-600"
                      checked={checked}
                      disabled={!r.ready || busy}
                      onChange={(e) =>
                        setSelection(
                          e.target.checked
                            ? [...selected, r.session_id]
                            : selected.filter((id) => id !== r.session_id),
                        )
                      }
                    />
                    <span className="min-w-0">
                      <span
                        className={cn(
                          "block truncate text-sm font-medium",
                          !r.ready && "text-neutral-500",
                        )}
                      >
                        {r.label}
                      </span>
                      <span className="flex items-center gap-1.5 text-xs text-neutral-500">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            r.ready ? "bg-success-500" : "bg-neutral-400",
                          )}
                        />
                        <span className="truncate">
                          {[r.availability, r.reason].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                    </span>
                  </label>
                  {!r.ready && <WatchCommand doc={doc} />}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {handoff.disabledReason && (
        <p className="mt-3 text-xs text-neutral-500">{handoff.disabledReason}</p>
      )}
      {failure && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {failure}
        </p>
      )}
      <details className="group mt-4 text-sm">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-xs font-medium text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300 [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-3.5 -rotate-90 transition-transform group-open:rotate-0" />
          Recent deliveries
        </summary>
        <div className="mt-2">
          <DeliveryStatus doc={doc} labels={labels} />
        </div>
      </details>
      <div className="mt-5 flex justify-end gap-2">
        <Button type="button" disabled={busy} onClick={close}>
          Close
        </Button>
        <Button
          variant="primary"
          disabled={!selected.length || busy || !handoff.pending || !!handoff.disabledReason}
          onClick={() => void send()}
        >
          <SendIcon className="size-3.5" />
          {busy ? "Sending…" : selected.length > 1 ? `Send to ${selected.length} agents` : "Send"}
        </Button>
      </div>
    </dialog>
  );
}

const deliveryTone: Record<string, string> = {
  acknowledged: "bg-success-50 text-success-800 dark:bg-success-400/10 dark:text-success-300",
  dispatched: "bg-primary-50 text-primary-700 dark:bg-primary-400/10 dark:text-primary-300",
  failed: "bg-red-50 text-red-700 dark:bg-red-400/10 dark:text-red-300",
  unconfirmed: "bg-warning-50 text-warning-800 dark:bg-warning-400/10 dark:text-warning-300",
};

export function DeliveryStatus({
  doc,
  labels = {},
}: {
  doc: string;
  labels?: Record<string, string>;
}) {
  const [error, setError] = useState("");
  const revision = useLive({ fast: [`doc:${doc}`, "docs"] });
  const deliveries = useQuery({
    queryKey: ["doc-deliveries", doc],
    queryFn: () => call<Delivery[]>("docs_deliveries", { artifact_id: doc }),
  });
  const { refetch } = deliveries;
  useEffect(() => {
    if (revision) void refetch();
  }, [revision, refetch]);
  return (
    <>
      {deliveries.data?.length === 0 && (
        <p className="text-xs text-neutral-500">No deliveries yet.</p>
      )}
      {!!deliveries.data?.length && (
        <ul className="max-h-48 space-y-1 overflow-y-auto">
          {deliveries.data.map((row) => (
            <li
              key={row.batch_id + row.session_id}
              className="flex items-center gap-2 rounded-md px-2 py-1 text-xs odd:bg-neutral-50 dark:odd:bg-neutral-800/40"
            >
              <span className="shrink-0 text-neutral-500">
                {row.event === "trashed" ? "Trash notice" : "Discussion"}
              </span>
              <span className="min-w-0 flex-1 truncate" title={row.error ?? row.session_id}>
                {labels[row.session_id] ?? row.session_id}
                {row.error && <span className="text-red-600"> · {row.error}</span>}
              </span>
              <Pill
                className={cn(
                  "shrink-0",
                  deliveryTone[row.state] ?? "bg-neutral-100 dark:bg-neutral-800",
                )}
              >
                {row.state}
              </Pill>
              {row.state === "failed" && (
                <Button
                  variant="ghost"
                  className="shrink-0 py-0.5"
                  onClick={async () => {
                    try {
                      await call("docs_retry_delivery", {
                        artifact_id: doc,
                        batch_id: row.batch_id,
                        recipient: row.session_id,
                        operation_key: crypto.randomUUID(),
                      });
                      await deliveries.refetch();
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                >
                  Retry
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(error || deliveries.error) && (
        <p role="alert" className="mt-1 text-xs text-red-600">
          {error || deliveries.error?.message}
        </p>
      )}
    </>
  );
}
