import { useEffect, useState } from "react";
import {
  approvalDisplayText,
  approvalTextParts,
  reviewableApproval,
} from "../shared/approval-content.ts";
import { type ConnectionIdentity, connectionActorLabel } from "../shared/client-access.ts";
import { request } from "./api.ts";
import { fullTime, relativeTime } from "./format.ts";
import { Icon } from "./icons.tsx";
import { Banner, Button, ErrorText, PageHeading, useAction } from "./ui.tsx";

export interface ApprovalView {
  connection?: ConnectionIdentity | null;
  id: string;
  operation: string;
  operation_key: string;
  state: string;
  revision: number;
  created_at: string;
  expires_at: string;
  operator_name: string;
  client_id: string;
  machine_name: string | null;
  project_name: string | null;
  harness: string | null;
  cwd: string | null;
  label: string | null;
  input: Record<string, unknown>;
  target: Record<string, unknown>;
  result: unknown;
  error: { code: string; message: string } | null;
}
const titles: Record<string, string> = {
  session_launch: "Launch an agent",
  session_prompt: "Send a prompt",
  session_cancel: "Stop execution",
  session_resume: "Resume a conversation",
};
const title = (row: ApprovalView) =>
  row.operation === "session_cancel"
    ? row.target.cancel_mode === "turn"
      ? "Cancel the current turn"
      : "Stop the execution"
    : (titles[row.operation] ?? row.operation);
export function useApprovals(refresh: number) {
  const [rows, setRows] = useState<ApprovalView[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events invalidate this snapshot.
  useEffect(() => {
    let live = true;
    void request<ApprovalView[]>("/api/approvals")
      .then((rows) => {
        if (live) setRows(rows);
      })
      .catch(() => {
        if (live) setRows([]);
      });
    return () => {
      live = false;
    };
  }, [refresh]);
  return rows;
}
export function ApprovalsView({ rows, changed }: { rows: ApprovalView[]; changed: () => void }) {
  const [selected, setSelected] = useState(
    new URLSearchParams(location.search).get("request") ?? "",
  );
  const [linked, setLinked] = useState<ApprovalView | null>(null);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let live = true;
    setLinked(null);
    setLoadError("");
    if (selected && !rows.some((row) => row.id === selected))
      void request<ApprovalView>(`/api/approvals/${encodeURIComponent(selected)}`)
        .then((row) => {
          if (live) setLinked(row);
        })
        .catch((error) => {
          if (live) setLoadError(error.message);
        });
    return () => {
      live = false;
    };
  }, [selected, rows]);
  const { busy, error, run } = useAction();
  useEffect(() => {
    if (!selected && rows.length && !matchMedia("(max-width: 760px)").matches)
      setSelected((rows.find((row) => row.state === "needs_approval") ?? rows[0]).id);
  }, [rows, selected]);
  const current = selected ? (rows.find((row) => row.id === selected) ?? linked) : null;
  const result = current?.result as { session?: { id: string }; session_id?: string } | null;
  const sessionId = result?.session?.id ?? result?.session_id;
  const reviewable =
    !current ||
    reviewableApproval(current.operation, current.input, {
      target: current.target,
      operator_name: current.operator_name,
      client_id: current.client_id,
      machine_name: current.machine_name,
      project_name: current.project_name,
      harness: current.harness,
      cwd: current.cwd,
      label: current.label,
    });
  const textParts =
    current?.operation === "session_prompt"
      ? approvalTextParts.safeParse(current.input.content)
      : null;
  const decide = (decision: "approve" | "deny") => {
    if (current) {
      setSelected(current.id);
      void run(async () => {
        await request(`/api/approvals/${current.id}/decision`, {
          decision,
          expected_revision: current.revision,
        });
        changed();
      });
    }
  };
  return (
    <div className="approvals">
      <PageHeading>
        <div>
          <h1>Request approvals</h1>
          <p>
            Review one exact request. Approval admits work to AllGather; it does not mean the coding
            agent has completed it.
          </p>
        </div>
      </PageHeading>
      <ErrorText>{loadError || error}</ErrorText>
      {!rows.length && !current ? (
        <div className="approvals-empty">
          <Icon name="approvals" />
          <h2>No requests need review</h2>
          <p>
            When an agent connection asks to launch, prompt, stop, or resume a coding agent and its
            access requires approval, the exact request appears here for you to approve or deny.
          </p>
        </div>
      ) : (
        <div className={`split ${current ? "has-selection" : ""}`}>
          <section className="split-list" aria-label="Requests">
            <div className="split-list-body">
              {rows.map((row) => (
                <button
                  type="button"
                  className={`split-row ${current?.id === row.id ? "selected" : ""}`}
                  aria-current={current?.id === row.id ? "true" : undefined}
                  key={row.id}
                  onClick={() => {
                    setSelected(row.id);
                    const url = new URL(location.href);
                    url.searchParams.set("request", row.id);
                    history.replaceState(null, "", url);
                  }}
                >
                  <span className="split-row-title">
                    <span className={`approval-dot ${row.state}`} aria-hidden="true" />
                    <strong>{title(row)}</strong>
                  </span>
                  <small>
                    <span className="approval-value">
                      {approvalDisplayText(connectionActorLabel(row.connection, row.operator_name))}
                    </span>
                    <span>{row.state.replaceAll("_", " ")}</span>
                    <time dateTime={row.created_at} title={fullTime(row.created_at)}>
                      {relativeTime(row.created_at)}
                    </time>
                  </small>
                </button>
              ))}
              {!rows.length && <p className="split-list-empty">No requests need review.</p>}
            </div>
          </section>
          <div className="split-detail">
            {current ? (
              <section className="approval-detail">
                <button
                  type="button"
                  className="split-back"
                  onClick={() => {
                    setSelected("");
                    const url = new URL(location.href);
                    url.searchParams.delete("request");
                    history.replaceState(null, "", url);
                  }}
                >
                  <Icon name="chevron" />
                  Requests
                </button>
                <header className="approval-header">
                  <span className={`approval-state ${current.state}`}>
                    {current.state.replaceAll("_", " ")}
                  </span>
                  <h2>{title(current)}</h2>
                  <p>
                    Requested by{" "}
                    <strong className="approval-value">
                      {approvalDisplayText(
                        connectionActorLabel(current.connection, current.operator_name),
                      )}
                    </strong>
                    . The client supplied this name.
                  </p>
                </header>
                <dl className="meta-grid approval-facts">
                  <dt>Machine</dt>
                  <dd>
                    <strong className="approval-value">
                      {approvalDisplayText(current.machine_name ?? "Machine")}
                    </strong>
                  </dd>
                  <dt>Project</dt>
                  <dd>
                    <span className="approval-value">
                      {approvalDisplayText(current.project_name ?? "Unassigned")}
                    </span>
                  </dd>
                  {typeof current.harness === "string" && (
                    <>
                      <dt>Agent</dt>
                      <dd>
                        <strong className="approval-value">
                          {approvalDisplayText(current.harness)}
                        </strong>
                        {current.input.mode === "terminal" ? " (terminal)" : ""}
                      </dd>
                    </>
                  )}
                  {typeof current.cwd === "string" && (
                    <>
                      <dt>Directory</dt>
                      <dd>
                        <code className="approval-value">{approvalDisplayText(current.cwd)}</code>
                      </dd>
                    </>
                  )}
                  {current.label && (
                    <>
                      <dt>Label</dt>
                      <dd>
                        <code className="approval-value">{approvalDisplayText(current.label)}</code>
                      </dd>
                    </>
                  )}
                  <dt>Requested</dt>
                  <dd>{fullTime(current.created_at)}</dd>
                  <dt>Expires</dt>
                  <dd>{fullTime(current.expires_at)}</dd>
                </dl>
                {current.input.force === true && (
                  <Banner>
                    Force resume stops and cleans up the recorded earlier executions before starting
                    a replacement.
                  </Banner>
                )}
                {!reviewable && (
                  <Banner>
                    This request or its identity/target metadata contains unsupported characters. It
                    cannot be approved. Submit a new request with visible, assigned Unicode text.
                    Prompts require text-only parts.
                  </Banner>
                )}
                {textParts?.success && (
                  <section className="approval-prompt" aria-label="Complete prompt">
                    <h3>
                      Prompt · {textParts.data.length} part{textParts.data.length === 1 ? "" : "s"}
                    </h3>
                    {textParts.data.map((block, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: ordered parts belong to this immutable request
                      <div key={`${current.id}:${index}`}>
                        <p className="muted small">
                          Part {index + 1} of {textParts.data.length} · Text
                        </p>
                        <pre className="approval-payload">{block.text || "[Empty text]"}</pre>
                      </div>
                    ))}
                  </section>
                )}
                <details className="approval-raw">
                  <summary>Exact request and target</summary>
                  <pre className="approval-payload">
                    {approvalDisplayText(
                      JSON.stringify({ target: current.target, request: current.input }, null, 2),
                    )}
                  </pre>
                </details>
                {current.error && <ErrorText>{current.error.message}</ErrorText>}
                {current.state === "succeeded" && (
                  <Banner>
                    Request admitted. Use the session and command status to check execution.
                    {sessionId && (
                      <>
                        {" "}
                        <a href={`/?view=sessions&session=${encodeURIComponent(sessionId)}`}>
                          Open session
                        </a>
                      </>
                    )}
                  </Banner>
                )}
                {current.state === "needs_approval" && (
                  <div className="actions approval-actions">
                    <Button variant="danger" disabled={busy} onClick={() => decide("deny")}>
                      Deny request
                    </Button>
                    <Button
                      variant="primary"
                      className="success"
                      disabled={busy || !reviewable}
                      onClick={() => decide("approve")}
                    >
                      Approve this request
                    </Button>
                  </div>
                )}
              </section>
            ) : (
              <div className="split-empty">
                <h2>No request selected</h2>
                <p>Requests from agents that need your approval appear in the list.</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
