import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { DocDetail, DocWatcher } from "../../../shared/docs.ts";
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
import {
  Button,
  cn,
  FoldTriangle,
  Pill,
  StrokeIcon,
  useCopyFlash,
  useEscape,
  usePopoverFocus,
} from "../ui.tsx";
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
  const revision = useLive({ fast: [`doc:${doc}`] });
  const { refetch } = options;
  useEffect(() => {
    if (revision) void refetch();
  }, [revision, refetch]);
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
      settleHandoff(handoff.docId, await handoff.send(target));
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

function AgentIcon() {
  return (
    <StrokeIcon className="doc-agent-robot size-4">
      <g className="doc-agent-bob">
        <g className="doc-agent-tilt">
          <path d="M3 11v6M21 11v6" />
          <path className="doc-agent-antenna" d="M12 3v3M9 3h3" />
          <rect x="6" y="6" width="12" height="14" rx="3" />
          <g className="doc-agent-glance">
            <g className="doc-agent-blink">
              <path d="M9 11v2M15 11v2" />
            </g>
          </g>
          <path d="M10 16h4" />
        </g>
      </g>
    </StrokeIcon>
  );
}
function CheckIcon({ className }: { className?: string }) {
  return (
    <StrokeIcon className={className}>
      <path d="m5 12 4 4L19 6" />
    </StrokeIcon>
  );
}
function Disclosure({
  label,
  meta,
  open,
  children,
}: {
  label: string;
  meta?: ReactNode;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details open={open} className="group">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-(--radius-menu-item) px-2 py-1.5 text-xs text-(--text-secondary) select-none hover:bg-(--bg-hover) hover:text-(--text) focus-visible:shadow-[inset_0_0_0_1px_var(--focus-ring)] focus-visible:outline-none group-open:text-(--text) max-md:min-h-10 [&::-webkit-details-marker]:hidden">
        <FoldTriangle open={false} className="size-2 text-(--text-faint) group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {meta}
      </summary>
      <div className="px-2 pt-1 pb-2 pl-6">{children}</div>
    </details>
  );
}

export function DocAgentsButton({
  detail: { delivery, threads, agentLabels, reviewActivity = [] },
  watchers = [],
}: {
  detail: Pick<DocDetail, "delivery" | "threads" | "agentLabels" | "reviewActivity">;
  watchers?: DocWatcher[];
}) {
  const { t } = useTranslation();
  const { open, setOpen, agents, target, select, options, doc } = useDocAgents();
  const trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const id = useId();
  usePopoverFocus(open, panel, trigger);
  useEscape(open, () => setOpen(false));
  const { copied, flash } = useCopyFlash();
  const workingAgents = new Set<string>();
  const workingThreads = new Set<string>();
  for (const { id, claim } of threads) {
    if (!claim) continue;
    workingAgents.add(claim.sessionId);
    workingThreads.add(id);
  }
  for (const { sessionId, threadIds } of reviewActivity) {
    workingAgents.add(sessionId);
    for (const id of threadIds) workingThreads.add(id);
  }
  const working = t("header.workingAgent", { count: workingAgents.size });
  const summary = workingThreads.size
    ? t("header.onThreadPlural", { agents: working, count: workingThreads.size })
    : working;
  const names = [...workingAgents]
    .map((id) => (agentLabels && Object.hasOwn(agentLabels, id) && agentLabels[id]) || id)
    .join(", ");
  const status = (agent: DocRecipient) =>
    agent.direct_push ? t("agents.directPush") : t("agents.watching");
  const unavailable = watchers.filter(
    (watcher) => watcher.error && !agents.some((a) => a.session_id === watcher.actor.sessionId),
  );
  const unavailableName = (watcher: DocWatcher) =>
    watcher.label || watcher.actor.sessionId || t("agents.agents");
  const description = workingAgents.size
    ? `${summary}\n${names}`
    : agents.length
      ? agents.map((agent) => `${status(agent)} · ${agent.label}`).join("\n")
      : unavailable.map((w) => `${t("agents.unavailable")} · ${unavailableName(w)}`).join("\n") ||
        undefined;
  const label = t("agents.agents");
  const command = `allgather doc watch ${doc}`;
  const query = search.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(query);
  const visible = agents.filter((a) => matches(a.label) || matches(a.session_id));
  const visibleUnavailable = unavailable.filter(
    (w) => matches(unavailableName(w)) || matches(w.actor.sessionId ?? ""),
  );
  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);
  const searchable = !options.isFetched || agents.length + unavailable.length > 0;
  const moveFocus = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const stops = Array.from(
      panel.current?.querySelectorAll<HTMLElement>("[data-agent-stop]") ?? [],
    );
    const current = stops.indexOf(document.activeElement as HTMLElement);
    if (current < 0) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    stops[(current + step + stops.length) % stops.length]?.focus();
  };
  return (
    <>
      <HeaderIconButton
        ref={trigger}
        className="relative"
        aria-label={label}
        aria-description={description}
        title={description ? `${label}\n${description}` : label}
        data-agent-ready={agents.length > 0 || undefined}
        data-agent-working={workingAgents.size > 0 || undefined}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <AgentIcon />
        {agents.length > 0 && !workingAgents.size && (
          <span
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-(--success) ring-1 ring-(--bg-page) max-md:top-1 max-md:right-1"
          />
        )}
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
            aria-label={label}
            onKeyDown={moveFocus}
            className="absolute top-full right-2 z-50 mt-1 max-h-[75dvh] w-[22rem] max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-lg [scrollbar-width:thin] border border-(--border-control) bg-(--bg-overlay) text-(--text) r3-popover"
          >
            {searchable && (
              <label className="sticky top-0 z-10 flex items-center gap-2 border-b border-(--border) bg-(--bg-overlay) px-3">
                <StrokeIcon className="size-4 shrink-0 text-(--text-faint)">
                  <circle cx="10.5" cy="10.5" r="6.5" />
                  <path d="m16 16 4 4" />
                </StrokeIcon>
                <input
                  type="search"
                  data-agent-stop
                  aria-label={t("agents.search")}
                  placeholder={t("agents.search")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="h-10 min-w-0 flex-1 bg-transparent text-xs text-(--text) outline-none placeholder:text-(--text-faint) max-md:text-md"
                />
              </label>
            )}
            {workingAgents.size > 0 && (
              <p className="border-b border-(--border) px-3 py-2 text-xs text-(--agent)">
                {summary}
                <span className="block break-all text-(--text-secondary)">{names}</span>
              </p>
            )}
            <section className="p-1.5">
              <h2 className="px-2 pt-1 pb-1.5 text-2xs font-semibold tracking-wide text-(--text-faint) uppercase">
                {t("agents.defaultAgent")}
              </h2>
              {options.error ? (
                <p role="alert" className="px-2 pb-2 text-xs text-(--danger)">
                  {options.error.message}
                </p>
              ) : options.isPending ? (
                <p className="px-2 pb-2 text-xs text-(--text-muted)">{t("agents.finding")}</p>
              ) : !visible.length && !visibleUnavailable.length ? (
                <p className="px-2 pb-2 text-xs text-(--text-muted)">
                  {query ? t("agents.noMatches") : t("agents.noAgents")}
                </p>
              ) : (
                <div className="max-h-64 overflow-y-auto">
                  {visible.map((a) => {
                    const chosen = target?.session_id === a.session_id;
                    return (
                      <button
                        key={a.session_id}
                        type="button"
                        data-agent-stop
                        aria-pressed={chosen}
                        title={a.label}
                        className="flex w-full items-center gap-2.5 rounded-(--radius-menu-item) px-2 py-1.5 text-left hover:bg-(--bg-hover) focus-visible:shadow-[inset_0_0_0_1px_var(--focus-ring)] focus-visible:outline-none aria-pressed:bg-(--accent-surface) max-md:min-h-11"
                        onClick={() => select(a.session_id)}
                      >
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-(--radius-control) bg-(--agent-surface) text-(--agent)">
                          <AgentIcon />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-xs font-medium text-(--text)">
                            {a.label}
                          </span>
                          <span className="truncate font-mono text-3xs text-(--text-faint)">
                            {a.session_id}
                          </span>
                        </span>
                        <span className="shrink-0 text-2xs text-(--success)">{status(a)}</span>
                        {chosen && <CheckIcon className="size-4 shrink-0 text-(--accent)" />}
                      </button>
                    );
                  })}
                  {visibleUnavailable.map((watcher) => (
                    <div key={watcher.id} className="px-2 py-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">{unavailableName(watcher)}</span>
                        <span className="shrink-0 text-2xs text-(--text-muted)">
                          {t("agents.unavailable")}
                        </span>
                      </div>
                      <p className="mt-0.5 break-words text-2xs text-(--text-secondary)">
                        {watcher.error}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <div className="border-t border-(--border) p-1.5">
              {options.isFetched && (
                <Disclosure
                  key={agents.length === 0 ? "empty" : "available"}
                  open={!agents.length}
                  label={t("agents.watch")}
                >
                  <div className="flex items-start gap-1 rounded-(--radius-control) border border-(--border) bg-(--bg-field) py-1 pr-1 pl-2.5">
                    <code className="min-w-0 flex-1 py-1 font-mono text-2xs break-all text-(--text-secondary) select-text">
                      {command}
                    </code>
                    <Button
                      variant="ghost"
                      className="shrink-0 p-1!"
                      title={copied ? t("agents.copied") : t("agents.copy")}
                      aria-label={copied ? t("agents.copied") : t("agents.copy")}
                      onClick={() => void copyText(command).then((ok) => ok && flash())}
                    >
                      {copied ? (
                        <CheckIcon className="size-3.5 text-(--success)" />
                      ) : (
                        <StrokeIcon className="size-3.5">
                          <rect x="9" y="9" width="12" height="12" rx="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </StrokeIcon>
                      )}
                    </Button>
                  </div>
                </Disclosure>
              )}
              {delivery && (
                <Disclosure
                  label={
                    delivery.event === "trashed" ? t("agents.trash") : t("agents.notification")
                  }
                  meta={
                    <Pill className="shrink-0 bg-(--bg-raised) text-(--text-muted)!">
                      {delivery.acknowledgement === "adapter"
                        ? t("agents.accepted")
                        : (delivery.acknowledgement ?? delivery.state)}
                    </Pill>
                  }
                >
                  <p className="text-xs whitespace-pre-wrap break-words text-(--text-secondary)">
                    {delivery.message}
                  </p>
                </Disclosure>
              )}
              <Disclosure label={t("agents.recent")}>
                <DeliveryStatus
                  doc={doc}
                  labels={Object.fromEntries(
                    options.data?.map((r) => [r.session_id, r.label]) ?? [],
                  )}
                />
              </Disclosure>
            </div>
          </div>
        </>
      )}
    </>
  );
}
const deliveryTone: Record<string, string> = {
  acknowledged: "bg-(--success-surface) text-(--success)!",
  dispatched: "bg-(--accent-surface) text-(--accent)!",
  failed: "bg-(--danger-surface) text-(--danger)!",
  unconfirmed: "bg-(--warning-surface) text-(--warning)!",
};

export function DeliveryStatus({
  doc,
  labels = {},
}: {
  doc: string;
  labels?: Record<string, string>;
}) {
  const { t } = useTranslation();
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
        <p className="text-xs text-(--text-muted)">{t("agents.noDeliveries")}</p>
      )}
      {!!deliveries.data?.length && (
        <ul className="max-h-48 divide-y divide-(--border-subtle) overflow-y-auto">
          {deliveries.data.map((row) => (
            <li
              key={row.batch_id + row.session_id}
              className="flex items-center gap-2 py-1.5 first:pt-0 last:pb-0"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs text-(--text)" title={row.session_id}>
                  {labels[row.session_id] ?? row.session_id}
                </span>
                <span className="truncate text-2xs text-(--text-faint)" title={row.error}>
                  {row.event === "trashed" ? t("agents.trashNotice") : t("agents.discussion")}
                  {row.error && <span className="text-(--danger)"> · {row.error}</span>}
                </span>
              </span>
              <Pill
                className={cn(
                  "shrink-0",
                  deliveryTone[row.state] ?? "bg-(--bg-raised) text-(--text-muted)!",
                )}
              >
                {row.state}
              </Pill>
              {row.state === "failed" && (
                <Button
                  variant="ghost"
                  className="shrink-0 px-1.5 py-0.5"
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
                  {t("agents.retry")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(error || deliveries.error) && (
        <p role="alert" className="mt-1 text-xs text-(--danger)">
          {error || deliveries.error?.message}
        </p>
      )}
    </>
  );
}
