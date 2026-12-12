// biome-ignore-all lint/suspicious/noArrayIndexKey: Content blocks keep their immutable source order within each keyed event.

import { useEffect, useRef, useState } from "react";
import type {
  AgentSession,
  Machine,
  Page,
  Role,
  SessionCommand,
  SessionEvent,
  SessionRuntime,
} from "../shared/contracts.ts";
import { hasManagedProtocol, hasTerminalProtocol, intersectControls } from "../shared/tower-acp.ts";
import type { CheckoutObservation } from "../shared/tower-catalog.ts";
import { call, mutation, request } from "./api.ts";
import { ContextLink } from "./context.tsx";
import { CopyId } from "./copy-id.tsx";
import { fullTime, relativeTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { useLive } from "./live.ts";
import { MachinePolicy } from "./machine-policy.tsx";
import { scopeFilter, singleProject } from "./project-scope.ts";
import { routeParams, updateRoute } from "./route.ts";
import { SyncedTranscript, type TranscriptAnchor, TranscriptSearch } from "./synced-transcript.tsx";
import { TowerPairing } from "./tower-enrollment.tsx";
import { TranscriptStorage } from "./transcript-storage.tsx";
import {
  Banner,
  Button,
  Chip,
  Dialog,
  ErrorText,
  FeaturePlaceholder,
  PageHeading,
  Select,
  useAction,
} from "./ui.tsx";

type Data = Record<string, unknown>;
const mebibytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`;
const staleReport = (receivedAt: string | null) =>
  !!receivedAt && Date.now() - Date.parse(receivedAt) > 15 * 60 * 1000;
const roleKind = (role: string) =>
  role.startsWith("You")
    ? "user"
    : role === "User"
      ? "user"
      : role === "Agent"
        ? "agent"
        : role === "Tool"
          ? "tool"
          : "event";
const managedAvailable = (machine: Machine | null | undefined) =>
  !!machine?.managed_enabled && hasManagedProtocol(machine.capabilities);
const terminalAvailable = (machine: Machine | null | undefined) =>
  !!machine?.managed_enabled &&
  machine.connected &&
  hasTerminalProtocol(machine.capabilities) &&
  machine.connection_scopes.includes("terminal:control");
interface OwnerRequest {
  id: string;
  kind: string;
  state: string;
  payload: Data;
  revision: number;
  runtime_generation: string;
}
function safeLink(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return ["https:", "http:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}
function Content({ value }: { value: unknown }) {
  const blocks = Array.isArray(value) ? value : [value];
  return (
    <>
      {blocks.map((block, index) => {
        if (typeof block === "string") return <span key={index}>{block}</span>;
        if (!block || typeof block !== "object") return null;
        const b = block as Data;
        if (b.type === "text" || typeof b.text === "string")
          return <span key={index}>{String(b.text ?? "")}</span>;
        const asset =
          typeof b.asset_id === "string"
            ? `/api/session-assets/${encodeURIComponent(b.asset_id)}`
            : null;
        if (
          !asset &&
          b.type === "image" &&
          typeof b.data === "string" &&
          typeof b.mimeType === "string" &&
          /^image\/(png|jpeg|gif|webp)$/.test(b.mimeType) &&
          /^[A-Za-z0-9+/]*={0,2}$/.test(b.data)
        )
          return (
            <img
              key={index}
              className="session-image"
              src={`data:${b.mimeType};base64,${b.data}`}
              alt="Captured session content"
            />
          );
        if (asset && b.type === "image")
          return (
            <img
              key={index}
              className="session-image"
              src={asset}
              alt={String(b.name ?? "Session image")}
            />
          );
        if (asset)
          return (
            <a key={index} href={asset} target="_blank" rel="noreferrer">
              {String(b.name ?? "Captured file")}
            </a>
          );
        const link = safeLink(b.uri);
        if (link)
          return (
            <a key={index} href={link} target="_blank" rel="noreferrer">
              {String(b.name ?? link)}
            </a>
          );
        if (b.resource && typeof b.resource === "object")
          return <Content key={index} value={b.resource} />;
        return (
          <details key={index}>
            <summary>{String(b.type ?? "Content")}</summary>
            <pre>{JSON.stringify(b, null, 2)}</pre>
          </details>
        );
      })}
    </>
  );
}
function RequestCard({
  item,
  live,
  send,
}: {
  item: OwnerRequest;
  live: boolean;
  send: (response: Data) => Promise<void>;
}) {
  const p = item.payload,
    schema = p.requestedSchema as
      | {
          properties?: Record<
            string,
            {
              type?: string;
              title?: string;
              description?: string;
              enum?: unknown[];
              default?: unknown;
              items?: { type?: string; enum?: string[] };
              minItems?: number;
            }
          >;
          required?: string[];
        }
      | undefined;
  const [values, setValues] = useState<Data>(() =>
      Object.fromEntries(
        Object.entries(schema?.properties ?? {})
          .filter(([, s]) => s.default !== undefined)
          .map(([key, s]) => [key, s.default]),
      ),
    ),
    { busy, error, run } = useAction();
  return (
    <section className="session-request">
      <strong>{item.kind === "permission" ? "Permission needed" : "Agent question"}</strong>
      <p>
        {typeof p.message === "string"
          ? p.message
          : typeof (p.toolCall as Data)?.title === "string"
            ? String((p.toolCall as Data).title)
            : "Review this request before responding."}
      </p>
      {p.toolCall !== undefined && (
        <details>
          <summary>Requested action</summary>
          <pre>{JSON.stringify(p.toolCall, null, 2)}</pre>
        </details>
      )}
      <ErrorText>{error}</ErrorText>
      {!live ? (
        <p className="muted">Reconnect to the active execution to respond.</p>
      ) : item.kind === "permission" ? (
        <div className="heading-actions">
          {(Array.isArray(p.options) ? p.options : []).map((o: Data) => (
            <Button
              key={String(o.optionId)}
              disabled={busy}
              onClick={() =>
                void run(() => send({ outcome: { outcome: "selected", optionId: o.optionId } }))
              }
            >
              {String(o.name ?? o.optionId)}
            </Button>
          ))}
          <Button
            disabled={busy}
            onClick={() => void run(() => send({ outcome: { outcome: "cancelled" } }))}
          >
            Cancel request
          </Button>
        </div>
      ) : p.mode === "url" ? (
        <>
          <p className="muted small">{String(p.url ?? "")}</p>
          {safeLink(p.url) && (
            <a
              className="button-link"
              href={safeLink(p.url)!}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => void run(() => send({ action: "accept" }))}
            >
              Open external request
            </a>
          )}
          <Button disabled={busy} onClick={() => void run(() => send({ action: "decline" }))}>
            Decline
          </Button>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => send({ action: "accept", content: values }));
          }}
        >
          {Object.entries(schema?.properties ?? {}).map(([key, field]) =>
            field.type === "array" &&
            field.items?.type === "string" &&
            Array.isArray(field.items.enum) ? (
              <fieldset key={key} disabled={busy}>
                <legend>{field.title ?? key}</legend>
                <p className="muted small">
                  {field.description}
                  {field.minItems ? ` Choose at least ${field.minItems}.` : ""}
                </p>
                {field.items.enum.map((option) => (
                  <label key={option} className="checkbox">
                    <input
                      type="checkbox"
                      checked={Array.isArray(values[key]) && values[key].includes(option)}
                      onChange={(e) => {
                        const selected = Array.isArray(values[key])
                          ? (values[key] as string[])
                          : [];
                        setValues({
                          ...values,
                          [key]: e.target.checked
                            ? [...selected, option]
                            : selected.filter((v) => v !== option),
                        });
                      }}
                    />
                    {option}
                  </label>
                ))}
              </fieldset>
            ) : (
              <label key={key} htmlFor={`${item.id}-${key}`}>
                {field.title ?? key}
                {field.enum ? (
                  <Select
                    id={`${item.id}-${key}`}
                    required={schema?.required?.includes(key)}
                    value={String(values[key] ?? "")}
                    onChange={(e) =>
                      setValues({
                        ...values,
                        [key]: field.enum?.find((v) => String(v) === e.target.value),
                      })
                    }
                  >
                    <option value="">Choose</option>
                    {field.enum.map((v) => (
                      <option key={String(v)} value={String(v)}>
                        {String(v)}
                      </option>
                    ))}
                  </Select>
                ) : field.type === "boolean" ? (
                  <input
                    id={`${item.id}-${key}`}
                    type="checkbox"
                    checked={!!values[key]}
                    onChange={(e) => setValues({ ...values, [key]: e.target.checked })}
                  />
                ) : (
                  <input
                    id={`${item.id}-${key}`}
                    required={schema?.required?.includes(key)}
                    type={["number", "integer"].includes(field.type ?? "") ? "number" : "text"}
                    step={field.type === "integer" ? 1 : "any"}
                    value={String(values[key] ?? "")}
                    onChange={(e) =>
                      setValues({
                        ...values,
                        [key]: ["number", "integer"].includes(field.type ?? "")
                          ? Number(e.target.value)
                          : e.target.value,
                      })
                    }
                  />
                )}
                <small>{field.description}</small>
              </label>
            ),
          )}
          <div className="heading-actions">
            <Button type="submit" variant="primary" disabled={busy}>
              Send response
            </Button>
            <Button disabled={busy} onClick={() => void run(() => send({ action: "decline" }))}>
              Decline
            </Button>
            <Button disabled={busy} onClick={() => void run(() => send({ action: "cancel" }))}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
function SessionDetail({
  session,
  machines,
  anchor,
  changed,
  back,
}: {
  session: AgentSession;
  machines: Machine[];
  anchor: TranscriptAnchor | null;
  changed: () => void;
  back: () => void;
}) {
  const [runtime, setRuntime] = useState<SessionRuntime | null>(null),
    [checkout, setCheckout] = useState<CheckoutObservation | null>(null),
    [events, setEvents] = useState<SessionEvent[]>([]),
    [commands, setCommands] = useState<SessionCommand[]>([]),
    [requests, setRequests] = useState<OwnerRequest[]>([]),
    [sources, setSources] = useState<Data[]>([]),
    [hasMore, setHasMore] = useState(false),
    [streamChosen, setStreamChosen] = useState(false),
    [batch, setBatch] = useState(0),
    [prompt, setPrompt] = useState(() => sessionStorage.getItem("prompt:" + session.id) ?? ""),
    [assets, setAssets] = useState<Data[]>([]),
    [errors, setErrors] = useState<Record<string, string>>({}),
    { busy, error: actionError, run } = useAction(),
    cursor = useRef(0),
    contentRevision = useRef(0),
    mounted = useRef(true),
    transcript = useRef({ loading: false, stale: false });
  const [lastDeletedAt, setLastDeletedAt] = useState<string | null>(null);
  const transcriptRevision = useLive({ fast: [`transcript:${session.id}`] }),
    stateRevision = useLive({ fast: [`session:${session.id}`], normal: ["sessions"] }),
    sourcesRevision = useLive({ normal: [`session:${session.id}`] });
  const error = Object.values(errors).find(Boolean) ?? "";
  const loaded = (resource: string) =>
    setErrors((all) => (all[resource] ? { ...all, [resource]: "" } : all));
  const failed = (resource: string, e: unknown) => {
    if (mounted.current)
      setErrors((all) => ({ ...all, [resource]: e instanceof Error ? e.message : String(e) }));
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Load new events on server invalidation or requested pagination, one request at a time.
  useEffect(() => {
    const state = transcript.current;
    if (state.loading) {
      state.stale = true;
      return;
    }
    state.loading = true;
    const page = (after: number) =>
      call<{
        items: SessionEvent[];
        has_more: boolean;
        next_sequence: number;
        content_revision: number;
        last_deleted_at: string | null;
      }>("session_transcript_events", { target_session_id: session.id, after, limit: 200 });
    void (async () => {
      try {
        do {
          state.stale = false;
          let e = await page(cursor.current);
          const reset = e.content_revision !== contentRevision.current;
          if (reset) e = await page(0);
          if (!mounted.current) return;
          contentRevision.current = e.content_revision;
          setLastDeletedAt(e.last_deleted_at);
          const items = e.items;
          setEvents((previous) => {
            const old = reset ? [] : previous;
            return [...old, ...items.filter((item) => !old.some((o) => o.id === item.id))];
          });
          cursor.current = e.next_sequence;
          setHasMore(e.has_more);
          loaded("transcript");
        } while (state.stale);
      } catch (e) {
        failed("transcript", e);
      } finally {
        state.loading = false;
      }
    })();
  }, [session.id, transcriptRevision, batch]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refetch on server invalidation.
  useEffect(() => {
    let active = true;
    void Promise.all([
      call<{ runtime: SessionRuntime | null; checkout: CheckoutObservation | null }>(
        "session_runtime_get",
        { target_session_id: session.id },
      ),
      call<Page<SessionCommand>>("session_commands", { target_session_id: session.id, limit: 100 }),
      call<OwnerRequest[]>("session_requests", { target_session_id: session.id }),
    ])
      .then(([r, c, q]) => {
        if (!active) return;
        setRuntime(r.runtime);
        setCheckout(r.checkout);
        setCommands(c.items);
        setRequests(q);
        loaded("state");
      })
      .catch((e) => active && failed("state", e));
    return () => {
      active = false;
    };
  }, [session.id, stateRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refetch on server invalidation.
  useEffect(() => {
    let active = true;
    void call<Data[]>("session_transcript_sources", { target_session_id: session.id })
      .then((rows) => {
        if (!active) return;
        setSources(rows);
        loaded("sources");
      })
      .catch((e) => active && failed("sources", e));
    return () => {
      active = false;
    };
  }, [session.id, sourcesRevision]);
  const rendered: { key: string; role: string; at: string; content: unknown; detail?: unknown }[] =
    [];
  const echoed = new Set(
    events
      .filter((e) =>
        ["user_message", "user_message_chunk"].includes(String(e.payload.sessionUpdate ?? e.kind)),
      )
      .map((e) => e.command_id),
  );
  for (const command of commands.filter(
    (c) =>
      c.kind === "prompt" && !echoed.has(c.id) && (!lastDeletedAt || c.created_at > lastDeletedAt),
  ))
    rendered.push({
      key: command.id,
      role: `You · ${command.state}`,
      at: command.created_at,
      content: command.payload.content,
    });
  for (const e of events) {
    const payload = (
        e.payload.update && typeof e.payload.update === "object" ? e.payload.update : e.payload
      ) as Data,
      type = String(payload.sessionUpdate ?? e.kind),
      role = type.includes("user_message")
        ? "User"
        : type.includes("agent_message")
          ? "Agent"
          : type.includes("tool_call")
            ? "Tool"
            : type === "gap"
              ? "Missing history"
              : type;
    const rawContent = payload.content ?? payload.text ?? payload.message;
    const content =
      rawContent && typeof rawContent === "object" && (rawContent as Data).type === "text"
        ? String((rawContent as Data).text ?? "")
        : rawContent;
    const previous = rendered.at(-1);
    if (
      type.endsWith("_message_chunk") &&
      previous?.role === role &&
      typeof previous.content === "string" &&
      (typeof content === "string" || (content as Data)?.type === "text")
    )
      previous.content +=
        typeof content === "string" ? content : String((content as Data).text ?? "");
    else
      rendered.push({
        key: e.id,
        role,
        at: e.occurred_at ?? e.received_at,
        content: content ?? null,
        detail: content === undefined ? payload : undefined,
      });
  }
  rendered.sort((a, b) => a.at.localeCompare(b.at));
  const mirrored = sources.filter((s) => s.kind === "native_mirror"),
    synced = mirrored.length > 0 && (!rendered.length || !!anchor || !streamChosen);
  const live =
    !!runtime &&
    runtime.connected &&
    !runtime.fenced &&
    !["ended", "error"].includes(runtime.state);
  const machine = runtime ? machines.find((m) => m.id === runtime.machine_id) : null;
  const controls =
    runtime &&
    (runtime.protocol === "terminal" ? terminalAvailable(machine) : managedAvailable(machine))
      ? intersectControls(
          runtime.controls,
          runtime.protocol === "terminal"
            ? machine?.terminal_controls[session.agent_type]
            : machine?.harness_controls[session.agent_type],
        )
      : null;
  const canPrompt = !!controls?.capabilities.includes("prompt") && !runtime?.stop_requested;
  const forceResume = !!runtime?.resume_requires_force;
  const canResume =
    !!runtime &&
    !!controls?.capabilities.includes("resume") &&
    !!machine?.connected &&
    machine.capabilities.includes("session-resume.v1") &&
    (forceResume
      ? machine.capabilities.includes("session-force-resume.v1")
      : ["ended", "error"].includes(runtime.state));
  return (
    <section className="session-detail">
      <div className="session-detail-main">
        <button type="button" className="split-back" onClick={back}>
          <Icon name="chevron" />
          Sessions
        </button>
        <header className="session-header section-line">
          <div className="session-heading">
            <h2>{session.label ?? session.id}</h2>
            <p className="session-meta">
              <span className={`session-state ${live ? "live" : ""}`}>
                {runtime
                  ? `${runtime.state}${runtime.connected ? "" : " · disconnected"}`
                  : session.identity_warnings?.some((w) => w.field === "execution")
                    ? "Multiple executions · Controls unavailable"
                    : session.observations?.some((o) => o.record)
                      ? mirrored.length
                        ? "Observed by Tower · Transcript synced"
                        : "Observed by Tower · Not managed"
                      : mirrored.length
                        ? "Transcript synced"
                        : sources.length
                          ? "Stored history"
                          : "Recorded activity · Not managed"}
              </span>
              <span>{session.agent_type}</span>
              {runtime && (
                <span>
                  {machine?.name ?? runtime.machine_id} · <code>{runtime.cwd}</code>
                </span>
              )}
            </p>
            {runtime?.checkout_id && (
              <p className="session-meta session-checkout">
                Checkout <CopyId value={runtime.checkout_id} /> ·{" "}
                {checkout ? (
                  <>
                    {checkout.path}
                    {!checkout.present
                      ? " · Removed"
                      : !checkout.available
                        ? " · Unavailable"
                        : !checkout.connected
                          ? " · Observation stale"
                          : ""}
                  </>
                ) : (
                  "Awaiting checkout observation"
                )}
              </p>
            )}
          </div>
          <div className="heading-actions">
            <ContextLink id={session.id} />
            <TranscriptStorage sessionId={session.id} changed={changed} />
            {runtime &&
              controls?.cancel_mode &&
              !runtime.stop_requested &&
              !["ended", "error"].includes(runtime.state) && (
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await call("session_cancel", {
                        target_session_id: session.id,
                        ...mutation(),
                      });
                      changed();
                    })
                  }
                >
                  {controls.cancel_mode === "runtime"
                    ? "Stop runtime and queued work"
                    : "Stop queued and current work"}
                </Button>
              )}
            {canResume && runtime && (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await call("session_resume", {
                      target_session_id: session.id,
                      machine_id: runtime.machine_id,
                      cwd: runtime.cwd,
                      ...(forceResume ? { force: true } : {}),
                      ...mutation(),
                    });
                    changed();
                  })
                }
              >
                {forceResume ? "Clean up and resume" : "Resume session"}
              </Button>
            )}
          </div>
        </header>
        {!!session.identity_warnings?.length && (
          <section className="notice session-identity-warnings" role="alert">
            <div>
              <h3>Session identity needs review</h3>
              <p>
                Some session identity information needs review. Conflicting values were retained.
              </p>
              {session.identity_warnings.map((warning) => (
                <details key={warning.id}>
                  <summary>{warning.field.replaceAll("_", " ")}</summary>
                  <p>{warning.message}</p>
                  <pre>{JSON.stringify(warning.values, null, 2)}</pre>
                </details>
              ))}
            </div>
          </section>
        )}
        {(session.native_session_id || !!session.aliases?.length) && (
          <div className="session-identity">
            {session.native_session_id && (
              <p className="muted small session-native-identity">
                Native identity:{" "}
                <CopyId
                  value={`${session.native_provider ?? session.agent_type}:${session.native_session_id}`}
                />
              </p>
            )}
            {!!session.aliases?.length && (
              <details className="session-aliases">
                <summary>Other recorded IDs ({session.aliases.length})</summary>
                <ul>
                  {session.aliases.map((id) => (
                    <li key={id}>
                      <CopyId value={id} />
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        <ErrorText>{error || actionError}</ErrorText>
        {canResume && forceResume && (
          <Banner>
            Clean up and resume stops the previous execution before starting a replacement. Current
            work is interrupted; stored conversation history is retained.
          </Banner>
        )}
        {controls?.cancel_mode === "runtime" &&
          !["ended", "error"].includes(runtime?.state ?? "") && (
            <Banner>
              {runtime?.stop_requested
                ? "Stopping this runtime. New work is blocked until termination is confirmed."
                : runtime?.protocol === "terminal"
                  ? "Stopping this terminal ends its runtime. Remote resume is not supported."
                  : "Stopping this agent ends its runtime. Continuing requires an explicit resume; AllGather will not restart it automatically."}
            </Banner>
          )}
        {runtime &&
          controls &&
          (!controls.capabilities.includes("permission_reply") ||
            !controls.capabilities.includes("configure")) && (
            <p className="muted small">
              {!controls.capabilities.includes("permission_reply") &&
                "Live permission replies are unavailable for this execution. "}
              {!controls.capabilities.includes("configure") &&
                "Live configuration changes are unavailable."}
            </p>
          )}
        {runtime?.migration_required && (
          <Banner>
            This execution predates the ACP proxy. Start a new ACP session; its history is retained.
          </Banner>
        )}
        {runtime?.protocol === "terminal" && (
          <Banner>
            This is a terminal session. AllGather stores lifecycle metadata, not terminal output.
            Prompts, permission replies, configuration, and resume are unavailable.
            {runtime.tower_session_id && (
              <>
                <br />
                On {machine?.name ?? "the development machine"}:{" "}
                <code>tower-cli attach {runtime.tower_session_id}</code>
              </>
            )}
          </Banner>
        )}
        {runtime?.fenced && runtime.termination === "unknown" && (
          <Banner>
            Contact with this execution was lost. Its process may still run. Controls are disabled,
            {runtime.protocol === "terminal"
              ? " Inspect or stop the terminal with Tower; remote replacement is unavailable."
              : " and force resume must confirm cleanup before starting a replacement."}
          </Banner>
        )}
        {sources.length > 0 && (
          <div className="session-coverage">
            {sources.map((s) => (
              <small key={String(s.id)}>
                {s.kind === "native_mirror"
                  ? `Synced from ${machines.find((m) => m.id === s.machine_id)?.name ?? "a machine"} · ${String(s.harness)} · ${String(s.files)} files · ${(Number(s.bytes) / 1048576).toFixed(1)} MiB${Number(s.decoded_bytes) < Number(s.bytes) ? " · indexing" : ""}`
                  : `${String(s.kind).replaceAll("_", " ")} · ${String(s.coverage)} coverage`}
              </small>
            ))}
            {mirrored.length > 0 && rendered.length > 0 && !anchor && (
              <Button variant="quiet" onClick={() => setStreamChosen((chosen) => !chosen)}>
                {streamChosen ? "Show synced transcript" : "Show captured stream"}
              </Button>
            )}
          </div>
        )}
        {requests
          .filter((q) => q.state === "pending")
          .map((q) => (
            <RequestCard
              key={q.id}
              item={q}
              live={
                live &&
                !runtime?.stop_requested &&
                !!controls?.capabilities.includes(
                  q.kind === "permission" ? "permission_reply" : "elicitation_reply",
                ) &&
                q.runtime_generation === runtime?.generation
              }
              send={async (response) => {
                await call("session_reply", {
                  request_id: q.id,
                  expected_revision: q.revision,
                  response,
                  ...mutation(),
                });
                changed();
              }}
            />
          ))}
        {synced && <SyncedTranscript sessionId={session.id} anchor={anchor} />}
        <section className="transcript" aria-label="Session transcript" hidden={synced}>
          {!rendered.length && (
            <p className="transcript-empty">No transcript events recorded yet.</p>
          )}
          {rendered.map((row) => (
            <article
              className="transcript-message"
              key={row.key}
              data-role={row.role}
              data-kind={roleKind(row.role)}
            >
              <header>
                <strong>{row.role}</strong>
                <time dateTime={row.at} title={fullTime(row.at)}>
                  {new Date(row.at).toLocaleTimeString(undefined, {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </header>
              <div className="message-content">
                <Content value={row.content} />
              </div>
              {row.detail !== undefined && (
                <details>
                  <summary>Details</summary>
                  <pre>{JSON.stringify(row.detail, null, 2)}</pre>
                </details>
              )}
            </article>
          ))}
          {hasMore && <Button onClick={() => setBatch((b) => b + 1)}>Load more history</Button>}
        </section>
        {commands.length > 0 && (
          <details className="detail-section command-delivery">
            <summary>Command delivery ({commands.length})</summary>
            {commands.map((c) => {
              const receipt = c.result as {
                state?: string;
                acceptance?: { level: string };
                dispatch?: { state: string };
              } | null;
              return (
                <div className="command-row" key={c.id}>
                  <strong>
                    {c.kind} · {c.state}
                  </strong>
                  {receipt?.acceptance && (
                    <p>
                      Accepted by the {receipt.acceptance.level}. Dispatch:{" "}
                      {receipt.dispatch?.state ?? "unknown"}. Turn completion is recorded
                      separately.
                    </p>
                  )}
                  {c.state === "unknown" && (
                    <Banner>
                      Acceptance is unknown. AllGather will query Tower’s receipt and will not
                      resend this command automatically.
                    </Banner>
                  )}
                  {c.result !== null && <pre>{JSON.stringify(c.result, null, 2)}</pre>}
                </div>
              );
            })}
          </details>
        )}
        {runtime &&
          canPrompt &&
          (runtime.acp_session_id || runtime.native_session_id) &&
          !runtime.fenced &&
          runtime.state !== "starting" &&
          !["ended", "error"].includes(runtime.state) && (
            <form
              className="session-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await call("session_prompt", {
                    target_session_id: session.id,
                    content: [
                      { type: "text", text: prompt },
                      ...assets.map((a) => ({
                        type: String(a.media_type).startsWith("image/") ? "image" : "resource_link",
                        asset_id: a.id,
                        mimeType: a.media_type,
                        name: a.name,
                      })),
                    ],
                    ...mutation(),
                  });
                  setPrompt("");
                  sessionStorage.removeItem("prompt:" + session.id);
                  setAssets([]);
                  changed();
                });
              }}
            >
              <label>
                Message
                <textarea
                  rows={4}
                  required={!assets.length}
                  value={prompt}
                  onChange={(e) => {
                    setPrompt(e.target.value);
                    sessionStorage.setItem("prompt:" + session.id, e.target.value);
                  }}
                  placeholder={
                    runtime.connected
                      ? "Ask the agent to continue…"
                      : "Your message will wait for reconnection."
                  }
                />
              </label>
              <div className="composer-actions">
                <label className="file-control">
                  <Icon name="upload" />
                  Attach file
                  <input
                    type="file"
                    disabled={
                      busy ||
                      !controls?.capabilities.some((c) =>
                        ["image_input", "resource_input"].includes(c),
                      )
                    }
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      void run(async () => {
                        if (file.size > 20 * 1024 * 1024)
                          throw new Error("Files must be at most 20 MiB");
                        if (
                          !controls?.capabilities.includes(
                            file.type.startsWith("image/") ? "image_input" : "resource_input",
                          )
                        )
                          throw new Error("This agent does not support that attachment type");
                        const bytes = new Uint8Array(await file.arrayBuffer());
                        let binary = "";
                        for (let i = 0; i < bytes.length; i += 8192)
                          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
                        const asset = await call<Data>("session_assets_add", {
                          target_session_id: session.id,
                          name: file.name,
                          media_type: file.type || "application/octet-stream",
                          data: btoa(binary),
                          ...mutation(),
                        });
                        setAssets((old) => [...old, asset]);
                      });
                    }}
                  />
                </label>
                {assets.map((a) => (
                  <small className="composer-asset" key={String(a.id)}>
                    {String(a.name)}
                  </small>
                ))}
                <Button
                  type="submit"
                  variant="primary"
                  disabled={busy || (!prompt.trim() && !assets.length)}
                >
                  Send
                </Button>
              </div>
            </form>
          )}
      </div>
      <aside className="session-insights" aria-label="Session insights">
        <FeaturePlaceholder title="Files changed">
          A live file-change summary is not collected yet. Recorded tool events remain in the
          transcript.
        </FeaturePlaceholder>
        <FeaturePlaceholder title="Verification checks">
          Automatic test and check results are not collected yet.
        </FeaturePlaceholder>
        {runtime?.protocol === "terminal" && (
          <FeaturePlaceholder title="Web terminal">
            Browser attachment is planned. Use Tower on your development machine to attach.
          </FeaturePlaceholder>
        )}
      </aside>
    </section>
  );
}
function MachineManager({
  machines,
  close,
  changed,
}: {
  machines: Machine[];
  close: () => void;
  changed: () => void;
}) {
  const [keys, setKeys] = useState<
      { id: string; machine_id: string; label: string; revoked_at: string | null }[]
    >([]),
    [policyFor, setPolicyFor] = useState(""),
    { busy, error, run } = useAction();
  const policyMachine = machines.find((m) => m.id === policyFor);
  useEffect(() => {
    void run(async () => setKeys(await request("/api/tower/credentials")));
  }, [run]);
  return (
    <Dialog title="Development machines" close={close} size="lg">
      <ErrorText>{error}</ErrorText>
      <section aria-labelledby="machines-title">
        <h3 id="machines-title" className="dialog-heading">
          Machines
        </h3>
        {machines.length ? (
          <ul className="list machine-list">
            {machines.map((m) => (
              <li key={m.id}>
                <span
                  className={`presence ${m.connected ? "running" : "offline"}`}
                  aria-hidden="true"
                />
                <div className="list-main">
                  <div className="list-title">
                    <span>{m.name}</span>
                    <span className="muted small">{m.connected ? "Connected" : "Offline"}</span>
                  </div>
                  <div className="list-meta">
                    <span>
                      {managedAvailable(m) && m.harnesses.some((h) => !!m.harness_controls[h])
                        ? "Managed sessions available"
                        : "Managed sessions are not available"}
                    </span>
                    <span>
                      {terminalAvailable(m) && Object.keys(m.terminal_controls).length
                        ? "Terminal launch available"
                        : "Terminal launch is not available"}
                    </span>
                    <span>
                      {m.policy_status === "applied"
                        ? `Policy ${m.policy_report?.applied_revision} applied`
                        : m.policy_status === "rejected"
                          ? `Policy ${m.policy_revision} rejected: ${m.policy_report?.reason ?? "review the policy"}`
                          : `Policy ${m.policy_revision} pending`}
                    </span>
                    {m.transcript_sync && (
                      <span>
                        Transcripts: {m.transcript_sync.files.toLocaleString()} files ·{" "}
                        {mebibytes(m.transcript_sync.bytes)} synced
                        {m.transcript_sync.report
                          ? m.transcript_sync.report.state === "disabled"
                            ? " · sync turned off on the machine"
                            : m.transcript_sync.report.pending_files
                              ? ` · ${m.transcript_sync.report.pending_files.toLocaleString()} files (${mebibytes(m.transcript_sync.report.pending_bytes)}) pending`
                              : " · up to date"
                          : " · no report from Tower yet"}
                        {staleReport(m.transcript_sync.report_received_at) && (
                          <>
                            {" · reported "}
                            <time
                              dateTime={m.transcript_sync.report_received_at ?? undefined}
                              title={fullTime(m.transcript_sync.report_received_at ?? "")}
                            >
                              {relativeTime(m.transcript_sync.report_received_at ?? "")}
                            </time>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                  {!!m.transcript_sync?.report?.issues.length && (
                    <details className="machine-issues">
                      <summary>
                        <Chip tone="warning">
                          {m.transcript_sync.report.issues.length} transcript sync{" "}
                          {m.transcript_sync.report.issues.length === 1 ? "issue" : "issues"}
                        </Chip>
                      </summary>
                      <ul>
                        {m.transcript_sync.report.issues.map((issue) => (
                          <li key={`${issue.kind}:${issue.harness}:${issue.path}`}>
                            <strong>{issue.kind.replaceAll("_", " ")}</strong> · {issue.harness} ·{" "}
                            <code>{issue.path}</code>
                            {issue.detail && <span> — {issue.detail}</span>}{" "}
                            <time
                              dateTime={new Date(issue.detected_at).toISOString()}
                              title={fullTime(new Date(issue.detected_at).toISOString())}
                            >
                              {relativeTime(new Date(issue.detected_at).toISOString())}
                            </time>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                <div className="list-actions">
                  <Button
                    className="compact"
                    aria-expanded={policyFor === m.id}
                    onClick={() => setPolicyFor(policyFor === m.id ? "" : m.id)}
                  >
                    {policyFor === m.id ? "Close policy" : "Edit policy"}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="list-empty">No machines are paired yet.</p>
        )}
      </section>
      {policyMachine && (
        <div className="dialog-section">
          <MachinePolicy
            key={`${policyMachine.id}:${policyMachine.revision}`}
            machine={policyMachine}
            changed={changed}
          />
        </div>
      )}
      <div className="dialog-section">
        <TowerPairing machines={machines} changed={changed} />
      </div>
      <section className="dialog-section" aria-labelledby="machine-keys-title">
        <h3 id="machine-keys-title" className="dialog-heading">
          Access keys
        </h3>
        {keys.length ? (
          <ul className="list">
            {keys.map((k) => (
              <li key={k.id}>
                <div className="list-main">
                  <div className="list-title">
                    <span>{k.label}</span>
                    {k.revoked_at && <span className="label-chip">Revoked</span>}
                  </div>
                  <div className="list-meta">
                    <span>{machines.find((m) => m.id === k.machine_id)?.name ?? k.machine_id}</span>
                  </div>
                </div>
                {!k.revoked_at && (
                  <div className="list-actions">
                    <Button
                      variant="danger"
                      className="compact"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await request(`/api/tower/credentials/${k.id}/revoke`, {});
                          setKeys(await request("/api/tower/credentials"));
                          changed();
                        })
                      }
                    >
                      Revoke
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="list-empty">No machine keys have been issued.</p>
        )}
      </section>
    </Dialog>
  );
}
export function SessionsView({ scope, changed }: { scope: string[]; changed: () => void }) {
  const project = singleProject(scope);
  const [page, setPage] = useState<Page<AgentSession>>({ items: [], total: 0, next_cursor: null }),
    [machines, setMachines] = useState<Machine[]>([]),
    [roles, setRoles] = useState<Role[]>([]),
    [selected, setSelected] = useState(routeParams().get("session") ?? ""),
    [query, setQuery] = useState(""),
    [taskFilter, setTaskFilter] = useState(""),
    [machineFilter, setMachineFilter] = useState(""),
    [since, setSince] = useState(""),
    [until, setUntil] = useState(""),
    [selectedRecord, setSelectedRecord] = useState<AgentSession | null>(null),
    [anchor, setAnchor] = useState<(TranscriptAnchor & { session: string }) | null>(null),
    [cursor, setCursor] = useState(0),
    [manage, setManage] = useState(false),
    [launch, setLaunch] = useState(false),
    [launchMode, setLaunchMode] = useState<"managed" | "terminal">("managed"),
    [machine, setMachine] = useState(""),
    [harness, setHarness] = useState(""),
    [cwd, setCwd] = useState(""),
    [role, setRole] = useState(""),
    [label, setLabel] = useState(""),
    [newRole, setNewRole] = useState(""),
    [loadError, setLoadError] = useState(""),
    { busy, error, run } = useAction();
  useEffect(() => {
    const action = routeParams().get("action");
    if (action !== "machines" && action !== "new-session") return;
    updateRoute((route) => route.delete("action"));
    if (action === "machines") setManage(true);
    else setLaunch(true);
  }, []);
  const sessionsRevision = useLive({ normal: ["sessions"] }),
    machinesRevision = useLive({ normal: ["machines"] }),
    rolesRevision = useLive({ normal: ["roles"] }),
    selectedRevision = useLive({
      normal: selected ? ["sessions", `session:${selected}`] : [],
    });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events reload committed server state.
  useEffect(() => {
    let active = true;
    void call<Page<AgentSession>>("sessions_search", {
      query,
      cursor,
      ...scopeFilter(scope),
      task_id: taskFilter || undefined,
      machine_id: machineFilter || undefined,
      since: since ? new Date(since).toISOString() : undefined,
      until: until ? new Date(until).toISOString() : undefined,
    })
      .then((s) => {
        if (active) {
          setPage(s);
          setLoadError("");
        }
      })
      .catch((e) => active && setLoadError(e.message));
    return () => {
      active = false;
    };
  }, [query, cursor, sessionsRevision, scope, taskFilter, machineFilter, since, until]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events reload committed server state.
  useEffect(() => {
    let active = true;
    void call<Machine[]>("machines_list")
      .then((m) => active && setMachines(m))
      .catch((e) => active && setLoadError(e.message));
    return () => {
      active = false;
    };
  }, [machinesRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events reload committed server state.
  useEffect(() => {
    let active = true;
    void call<Role[]>("roles_list")
      .then((r) => active && setRoles(r))
      .catch((e) => active && setLoadError(e.message));
    return () => {
      active = false;
    };
  }, [rolesRevision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Keep direct session links and current selection independent of result-page membership.
  useEffect(() => {
    let active = true;
    if (!selected) {
      setSelectedRecord(null);
      return;
    }
    void call<AgentSession>("sessions_get", { target_session_id: selected })
      .then((s) => {
        if (active) {
          setSelectedRecord(s);
          if (s.id !== selected) {
            updateRoute((route) => route.set("session", s.id));
            setSelected(s.id);
          }
        }
      })
      .catch((e) => active && setLoadError(e.message));
    return () => {
      active = false;
    };
  }, [selected, selectedRevision]);
  const selectSession = (id: string) => {
    setAnchor(null);
    setSelected(id);
    updateRoute((route) => {
      if (id) route.set("session", id);
      else route.delete("session");
    });
  };
  const activeFilters = [taskFilter, machineFilter, since, until].filter(Boolean).length;
  const createRole = () =>
    void run(async () => {
      if (!newRole.trim()) return;
      const created = await call<Role>("roles_create", { name: newRole.trim(), ...mutation() });
      setRoles((old) => [...old, created]);
      setRole(created.id);
      setNewRole("");
      changed();
    });
  const current =
      page.items.find((s) => s.id === selected) ??
      (selectedRecord?.id === selected ? selectedRecord : null),
    chosen = machines.find((m) => m.id === machine),
    supported = launchMode === "terminal" ? terminalAvailable(chosen) : managedAvailable(chosen),
    launchControls =
      launchMode === "terminal" ? chosen?.terminal_controls : chosen?.harness_controls;
  return (
    <>
      <PageHeading>
        <div>
          <h1>Sessions</h1>
          <p>Read past work and run agents on your development machines.</p>
        </div>
        <div className="heading-actions">
          <TranscriptStorage changed={changed} />
          <Button onClick={() => setManage(true)}>Machines</Button>
          <Button variant="primary" onClick={() => setLaunch(true)}>
            New session
          </Button>
        </div>
      </PageHeading>
      <ErrorText>{loadError || error}</ErrorText>
      <div className={`split session-layout ${current ? "has-selection" : ""}`}>
        <section className="split-list session-list" aria-label="Sessions">
          <div className="split-list-head">
            <label className="search">
              <span className="sr-only">Search sessions</span>
              <Icon name="search" />
              <input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(0);
                }}
                placeholder="Search sessions"
              />
            </label>
            <details className="filter-details">
              <summary>
                Filters
                {activeFilters > 0 && <span className="filter-count">{activeFilters}</span>}
              </summary>
              <div className="filter-grid">
                <label>
                  Task ID
                  <input
                    value={taskFilter}
                    onChange={(e) => {
                      setTaskFilter(e.target.value);
                      setCursor(0);
                    }}
                    placeholder="Any task"
                  />
                </label>
                <label>
                  Has run on
                  <Select
                    value={machineFilter}
                    onChange={(e) => {
                      setMachineFilter(e.target.value);
                      setCursor(0);
                    }}
                  >
                    <option value="">Any machine</option>
                    {machines.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <label>
                  Created since
                  <input
                    type="datetime-local"
                    value={since}
                    onChange={(e) => {
                      setSince(e.target.value);
                      setCursor(0);
                    }}
                  />
                </label>
                <label>
                  Created before
                  <input
                    type="datetime-local"
                    value={until}
                    onChange={(e) => {
                      setUntil(e.target.value);
                      setCursor(0);
                    }}
                  />
                </label>
              </div>
            </details>
          </div>
          <div className="split-list-body">
            {page.items.map((s) => (
              <button
                type="button"
                className={`split-row ${selected === s.id ? "selected" : ""}`}
                aria-current={selected === s.id ? "true" : undefined}
                key={s.id}
                onClick={() => selectSession(s.id)}
              >
                <span className="split-row-title">
                  <span className={`agent-avatar ${s.agent_type}`} aria-hidden="true">
                    {s.agent_type.slice(0, 2).toUpperCase()}
                  </span>
                  <strong>{s.label ?? s.id}</strong>
                </span>
                <small>
                  <span>{s.agent_type}</span>
                  {s.role_id && (
                    <span>{roles.find((r) => r.id === s.role_id)?.name ?? s.role_id}</span>
                  )}
                  <time dateTime={s.updated_at} title={fullTime(s.updated_at)}>
                    {relativeTime(s.updated_at)}
                  </time>
                  {!!s.identity_warnings?.length && (
                    <Chip tone="warning">{s.identity_warnings.length} identity warnings</Chip>
                  )}
                </small>
              </button>
            ))}
            {!page.items.length && (
              <p className="split-list-empty">
                {query || activeFilters
                  ? "No sessions match."
                  : "Declared agent runs and imported history appear here."}
              </p>
            )}
            <TranscriptSearch
              query={query}
              filter={{
                ...(project ? { project_id: project } : {}),
                ...(machineFilter ? { machine_id: machineFilter } : {}),
                ...(since ? { after: new Date(since).toISOString() } : {}),
                ...(until ? { before: new Date(until).toISOString() } : {}),
              }}
              open={(hit) => {
                selectSession(hit.session_id);
                setAnchor({ session: hit.session_id, id: hit.entry_id, at: hit.at });
              }}
            />
          </div>
          {(cursor > 0 || page.next_cursor !== null) && (
            <div className="pagination">
              <Button disabled={!cursor} onClick={() => setCursor(Math.max(0, cursor - 50))}>
                Previous
              </Button>
              <Button
                disabled={page.next_cursor === null}
                onClick={() => setCursor(page.next_cursor ?? 0)}
              >
                Next
              </Button>
            </div>
          )}
        </section>
        <div className="split-detail">
          {current ? (
            <SessionDetail
              key={current.id}
              session={current}
              machines={machines}
              anchor={anchor?.session === current.id ? anchor : null}
              changed={changed}
              back={() => selectSession("")}
            />
          ) : (
            <div className="split-empty">
              <h2>Select a session</h2>
              <p>Stored transcripts remain readable while a machine is offline.</p>
            </div>
          )}
        </div>
      </div>
      {manage && (
        <MachineManager machines={machines} close={() => setManage(false)} changed={changed} />
      )}{" "}
      {launch && (
        <Dialog title="New agent session" close={() => setLaunch(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const result = await call<{ session: AgentSession }>("session_launch", {
                  machine_id: machine,
                  project_id: project || undefined,
                  harness,
                  mode: launchMode,
                  cwd,
                  role_id: role || undefined,
                  label: label || undefined,
                  ...mutation(),
                });
                selectSession(result.session.id);
                setLaunch(false);
                changed();
              });
            }}
          >
            <label>
              Machine
              <Select
                required
                value={machine}
                onChange={(e) => {
                  setMachine(e.target.value);
                  setHarness("");
                }}
              >
                <option value="">Choose a machine</option>
                {machines.map((m) => (
                  <option value={m.id} key={m.id}>
                    {m.name}
                    {m.connected ? "" : " · offline"}
                  </option>
                ))}
              </Select>
            </label>
            <label>
              Session mode
              <Select
                value={launchMode}
                onChange={(e) => {
                  setLaunchMode(e.target.value as "managed" | "terminal");
                  setHarness("");
                }}
              >
                <option value="managed">Managed agent</option>
                <option value="terminal">Terminal</option>
              </Select>
            </label>
            {chosen && !supported && (
              <Banner>
                {launchMode === "terminal"
                  ? "Terminal launch requires a connected Tower with terminal support and explicit terminal:control consent."
                  : "Managed sessions are not enabled for this connection."}
              </Banner>
            )}
            <label>
              Agent
              <Select required value={harness} onChange={(e) => setHarness(e.target.value)}>
                <option value="">Choose an agent</option>
                {Object.keys(launchControls ?? {}).map((h) => (
                  <option value={h} key={h}>
                    {h}
                  </option>
                ))}
              </Select>
            </label>
            {launchControls?.[harness]?.cancel_mode === "runtime" && (
              <Banner>
                {launchMode === "terminal"
                  ? "This starts a terminal immediately. Attach with Tower on the development machine. Remote prompt and resume are unavailable."
                  : "Stopping this agent terminates its runtime. Resume requires a new explicit action."}
              </Banner>
            )}
            <label>
              Working directory
              <input
                required
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/work/project"
              />
            </label>
            <label>
              Session label
              <input value={label} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <label>
              Role
              <Select value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="">No role</option>
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </label>
            <details className="form-disclosure">
              <summary>Create a role</summary>
              <div className="inline-form">
                <input
                  aria-label="New role name"
                  value={newRole}
                  placeholder="Reviewer"
                  onChange={(e) => setNewRole(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    createRole();
                  }}
                />
                <Button disabled={busy || !newRole.trim()} onClick={createRole}>
                  Create role
                </Button>
              </div>
            </details>
            <ErrorText>{error}</ErrorText>
            <div className="actions">
              <Button onClick={() => setLaunch(false)}>Cancel</Button>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !supported || !launchControls?.[harness]}
              >
                Start session
              </Button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
