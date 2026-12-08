import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { call } from "../../api.ts";
import { copyText } from "../clipboard.ts";
import { settleHandoff } from "../handoff-request.ts";
import { Button } from "../ui.tsx";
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
        Send to agents
      </Button>
      {open && active && <Picker handoff={handoff} close={() => setOpen(false)} />}
    </>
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
  async function send() {
    setBusy(true);
    try {
      const outcome = await handoff.send(selected);
      if (outcome) settleHandoff(doc, outcome);
      await qc.invalidateQueries({ queryKey: ["doc-deliveries", doc] });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog
      ref={setDialog}
      onCancel={close}
      className="m-auto max-h-[80vh] w-96 overflow-y-auto rounded-lg bg-white p-4 text-sm dark:bg-neutral-900 dark:text-white"
    >
      <h2>Send to agents</h2>
      {options.data?.map((r) => (
        <div className="py-2" key={r.session_id}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(r.session_id)}
              disabled={!r.ready || busy}
              onChange={(e) =>
                setSelection(
                  e.target.checked
                    ? [...selected, r.session_id]
                    : selected.filter((id) => id !== r.session_id),
                )
              }
            />{" "}
            {r.label}
          </label>
          <small className="block">{[r.reason, r.availability].filter(Boolean).join(" · ")}</small>
          {!r.ready && (
            <Button onClick={() => void copyText(`allgather doc watch ${doc}`)}>
              Copy watch command
            </Button>
          )}
        </div>
      ))}
      {options.data?.length === 0 && <p>No sessions available. Comments stay in this document.</p>}
      <Button
        disabled={!selected.length || busy || !handoff.pending || !!handoff.disabledReason}
        onClick={() => void send()}
      >
        Send
      </Button>{" "}
      <Button onClick={close}>Close</Button>
      <DeliveryStatus doc={doc} />
      {(error || options.error) && <p role="alert">{error || options.error?.message}</p>}
    </dialog>
  );
}

export function DeliveryStatus({ doc }: { doc: string }) {
  const [error, setError] = useState("");
  const deliveries = useQuery({
    queryKey: ["doc-deliveries", doc],
    queryFn: () => call<Delivery[]>("docs_deliveries", { artifact_id: doc }),
    refetchInterval: 2000,
  });
  return (
    <>
      {deliveries.data?.length === 0 && <p>No deliveries.</p>}
      {deliveries.data?.map((row) => (
        <div key={row.batch_id + row.session_id}>
          {row.event === "trashed" ? "Trash notice" : "Discussion"} · {row.session_id} · {row.state}
          {row.error && ` · ${row.error}`}
          {row.state === "failed" && (
            <Button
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
        </div>
      ))}
      {(error || deliveries.error) && <p role="alert">{error || deliveries.error?.message}</p>}
    </>
  );
}
