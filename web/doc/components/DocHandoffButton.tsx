import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { DocDelivery } from "../../../shared/doc-delivery.ts";
import { call } from "../../api.ts";
import { useLive } from "../../live.ts";
import { copyText } from "../clipboard.ts";
import { readDisplayPreference, writeDisplayPreference } from "../display-storage.ts";
import {
  type DocRecipient,
  handoffAgents,
  previewRequestedHandoff,
  settleHandoff,
} from "../handoff-request.ts";
import { useTranslation } from "../i18n.ts";
import { Button, cn, Pill, StrokeIcon, useCopyFlash, useEscape, usePopoverFocus } from "../ui.tsx";
import type { useDocHandoff } from "../useDocHandoff.ts";
import { HeaderIconButton } from "./WorkspaceHeader.tsx";

interface Delivery {
  batch_id: string;
  event?: string;
  error?: string;
  session_id: string;
  state: string;
}

function useAgents(doc: string, latestSeq: number | undefined) {
  const [open, setOpen] = useState(false);
  const storageKey = `allgather:doc-agent:${doc}`;
  const [preferred, setPreferred] = useState(() => readDisplayPreference(storageKey));
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null)
        setPreferred(readDisplayPreference(storageKey));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);
  const options = useQuery({
    queryKey: ["doc-recipients", doc, latestSeq],
    queryFn: () => call<DocRecipient[]>("docs_recipients", { doc_id: doc }),
    refetchInterval: (query) =>
      open || preferred || query.state.data?.some((r) => r.selected && r.direct_push)
        ? 2000
        : false,
  });
  const { agents, target } = handoffAgents(options.isError ? [] : (options.data ?? []), preferred);
  const select = (id: string) => {
    writeDisplayPreference(storageKey, id);
    setPreferred(id);
    setOpen(false);
  };
  return { open, setOpen, agents, target, select, options, doc };
}
const AgentContext = createContext<ReturnType<typeof useAgents> | null>(null);
export function DocAgentProvider({
  doc,
  latestSeq,
  children,
}: {
  doc: string;
  latestSeq: number | undefined;
  children: ReactNode;
}) {
  const value = useAgents(doc, latestSeq);
  return <AgentContext.Provider value={value}>{children}</AgentContext.Provider>;
}
function useDocAgents() {
  const value = useContext(AgentContext);
  if (!value) throw new Error("Missing document agent provider");
  return value;
}
export function DocHandoffButton({
  handoff,
  active = true,
}: {
  handoff: ReturnType<typeof useDocHandoff>;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const { target, setOpen } = useDocAgents();
  const blocked = !!target && (handoff.isPending || !handoff.pending || !!handoff.disabledReason);
  const send = async () => {
    if (!target) {
      setOpen(true);
      settleHandoff(handoff.docId);
      return;
    }
    if (
      blocked ||
      (previewRequestedHandoff(handoff.docId) &&
        !window.confirm(t("agents.confirmPreview", { label: target.label })))
    ) {
      settleHandoff(handoff.docId);
      return;
    }
    try {
      settleHandoff(handoff.docId, await handoff.send(target.session_id));
    } catch {
      settleHandoff(handoff.docId);
    }
  };
  return (
    <Button
      data-doc-handoff
      variant="primary"
      disabled={!active}
      aria-disabled={blocked || !active}
      title={
        target
          ? (handoff.disabledReason ?? t("agents.sendTo", { label: target.label }))
          : t("agents.select")
      }
      className={blocked ? "opacity-40" : ""}
      onClick={() => void send()}
    >
      <SendIcon className="size-3.5" />
      {target ? (handoff.isPending ? t("agents.sending") : t("agents.send")) : t("agents.choose")}
    </Button>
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

export function DocAgentsButton({ delivery }: { delivery?: DocDelivery | null }) {
  const { t } = useTranslation();
  const { open, setOpen, agents, target, select, options, doc } = useDocAgents();
  const trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const id = useId();
  usePopoverFocus(open, panel, trigger);
  useEscape(open, () => setOpen(false));
  const { copied, flash } = useCopyFlash();
  const command = `allgather doc watch ${doc}`;
  const visible = agents.filter((a) =>
    [a.label, a.session_id].some((text) =>
      text.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);
  return (
    <>
      <HeaderIconButton
        ref={trigger}
        aria-label={t("agents.agents")}
        title={t("agents.agents")}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <StrokeIcon className="size-4">
          <rect x="3" y="7" width="18" height="13" rx="3" />
          <path d="M12 7V3m-2 0h4M8 12v2m8-2v2m-6 3h4" />
        </StrokeIcon>
      </HeaderIconButton>
      {open && (
        <>
          <button
            className="fixed inset-0 z-40 cursor-default"
            type="button"
            aria-label={t("agents.close")}
            onClick={() => setOpen(false)}
          />
          <div
            ref={panel}
            role="dialog"
            id={id}
            aria-label={t("agents.agents")}
            className="absolute top-full right-2 z-50 mt-1 max-h-[75dvh] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg border border-(--border-control) bg-(--bg-overlay) p-3 text-(--text) r3-popover"
          >
            <h2 className="mb-2 text-sm font-semibold">{t("agents.defaultAgent")}</h2>
            <input
              type="search"
              aria-label={t("agents.search")}
              placeholder={t("agents.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded border border-(--border-control) bg-(--bg-field) px-2 py-1 text-sm"
            />
            <div className="my-2 max-h-56 overflow-y-auto">
              {options.error ? (
                <p role="alert" className="text-xs text-(--danger)">
                  {options.error.message}
                </p>
              ) : options.isPending ? (
                <p className="text-xs text-(--text-muted)">{t("agents.finding")}</p>
              ) : !visible.length ? (
                <p className="py-2 text-xs text-(--text-muted)">
                  {agents.length ? t("agents.noMatches") : t("agents.noAgents")}
                </p>
              ) : (
                visible.map((a) => (
                  <button
                    key={a.session_id}
                    type="button"
                    aria-pressed={target?.session_id === a.session_id}
                    className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-sm hover:bg-(--bg-hover) aria-pressed:bg-(--bg-selected)"
                    onClick={() => select(a.session_id)}
                  >
                    <span className="min-w-0 truncate" title={a.session_id}>
                      {a.label}
                    </span>
                    {target?.session_id === a.session_id && <span aria-hidden="true">✓</span>}
                  </button>
                ))
              )}
            </div>
            {options.isFetched && (
              <details
                key={agents.length === 0 ? "empty" : "available"}
                open={!agents.length}
                className="border-t border-(--border) py-2 text-xs"
              >
                <summary className="cursor-pointer font-medium">{t("agents.watch")}</summary>
                <code className="my-2 block break-all rounded bg-(--bg-field) p-2">{command}</code>
                <Button
                  variant="ghost"
                  onClick={() => void copyText(command).then((ok) => ok && flash())}
                >
                  {copied ? t("agents.copied") : t("agents.copy")}
                </Button>
              </details>
            )}
            {delivery && (
              <details className="border-t border-(--border) py-2 text-xs">
                <summary className="cursor-pointer font-medium">
                  {delivery.event === "trashed" ? t("agents.trash") : t("agents.notification")} ·{" "}
                  {delivery.acknowledgement === "adapter"
                    ? t("agents.accepted")
                    : (delivery.acknowledgement ?? delivery.state)}
                </summary>
                <p className="mt-2 whitespace-pre-wrap break-words text-(--text-secondary)">
                  {delivery.message}
                </p>
              </details>
            )}
            <details className="border-t border-(--border) pt-2 text-xs">
              <summary className="cursor-pointer font-medium">{t("agents.recent")}</summary>
              <DeliveryStatus
                doc={doc}
                labels={Object.fromEntries(options.data?.map((r) => [r.session_id, r.label]) ?? [])}
              />
            </details>
          </div>
        </>
      )}
    </>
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
    queryFn: () => call<Delivery[]>("docs_deliveries", { doc_id: doc }),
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
                        doc_id: doc,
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
