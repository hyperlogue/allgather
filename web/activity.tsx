import { useEffect, useState } from "react";
import { type ConnectionIdentity, connectionActorLabel } from "../shared/client-access.ts";
import type { Page } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { CopyId } from "./copy-id.tsx";
import { fullTime, operationParts, relativeTime } from "./format.ts";
import { useLive } from "./live.ts";
import { scopeFilter } from "./project-scope.ts";
import { Button, ErrorText } from "./ui.tsx";

interface Entry {
  connection?: ConnectionIdentity | null;
  id: string;
  operation: string;
  operator_name: string;
  operator_kind: string;
  session_id: string | null;
  role_name: string | null;
  connection_id: string;
  inlet: string;
  at: string;
  changes: {
    sequence: number;
    entity_type: string;
    entity_id: string;
    change_kind: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
  }[];
}
export function Activity({ scope }: { scope: string[] }) {
  const refresh = useLive({ normal: ["activity"] });
  const [operator, setOperator] = useState(""),
    [task, setTask] = useState(""),
    [run, setRun] = useState(""),
    [connection, setConnection] = useState(""),
    [operation, setOperation] = useState(""),
    [since, setSince] = useState(""),
    [until, setUntil] = useState(""),
    [entity, setEntity] = useState(""),
    [page, setPage] = useState<Page<Entry>>({ items: [], total: 0, next_cursor: null }),
    [cursor, setCursor] = useState(0),
    [error, setError] = useState("");
  const filters = JSON.stringify({
    ...scopeFilter(scope),
    operator_id: operator || undefined,
    task_id: task || undefined,
    run_id: run || undefined,
    connection_id: connection || undefined,
    operation: operation || undefined,
    entity_id: entity || undefined,
    since: since ? new Date(since).toISOString() : undefined,
    until: until ? new Date(until).toISOString() : undefined,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh invalidates the audit snapshot.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(
      () =>
        void call<Page<Entry>>("audit_list", { ...JSON.parse(filters), cursor, limit: 25 })
          .then((data) => {
            if (live) {
              setPage(data);
              setError("");
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          }),
      150,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [filters, cursor, refresh]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reset the page when filters change.
  useEffect(() => setCursor(0), [filters]);
  const active = [operator, task, run, connection, operation, entity, since, until].filter(
    Boolean,
  ).length;
  return (
    <div className="page activity">
      <header className="page-header">
        <div>
          <h1>Activity</h1>
          <p>
            Owner and agent changes with their recorded effects. Names are reported by clients;
            access comes from the authenticated connection.
          </p>
        </div>
      </header>
      <details className="filter-details filter-panel">
        <summary>Filters{active ? ` · ${active} active` : ""}</summary>
        <div className="filter-grid">
          <label>
            Operator
            <input
              value={operator}
              onChange={(e) => setOperator(e.target.value)}
              placeholder="Actor ID"
            />
          </label>
          <label>
            Task ID
            <input value={task} onChange={(e) => setTask(e.target.value)} />
          </label>
          <label>
            Run ID
            <input value={run} onChange={(e) => setRun(e.target.value)} />
          </label>
          <label>
            Connection ID
            <input value={connection} onChange={(e) => setConnection(e.target.value)} />
          </label>
          <label>
            Operation
            <input value={operation} onChange={(e) => setOperation(e.target.value)} />
          </label>
          <label>
            Entity ID
            <input value={entity} onChange={(e) => setEntity(e.target.value)} />
          </label>
          <label>
            From
            <input type="datetime-local" value={since} onChange={(e) => setSince(e.target.value)} />
          </label>
          <label>
            Through
            <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
        </div>
      </details>
      <ErrorText>{error}</ErrorText>
      {page.items.length ? (
        <ol className="audit-list">
          {page.items.map((entry) => {
            const { noun, verb } = operationParts(entry.operation);
            const subject = entry.changes.find((c) => c.entity_type === "task") ?? entry.changes[0];
            const actor = connectionActorLabel(entry.connection, entry.operator_name);
            return (
              <li key={entry.id} className="audit-entry">
                <span
                  className={`audit-avatar ${entry.operator_kind === "agent" ? "agent" : ""}`}
                  aria-hidden="true"
                >
                  {actor.slice(0, 1).toUpperCase()}
                </span>
                <div className="audit-main">
                  <p className="audit-line">
                    <strong>{actor}</strong>
                    {entry.role_name && <span className="muted"> as {entry.role_name}</span>}
                    <span className="audit-operation">
                      {noun && <span>{noun}</span>}
                      {verb}
                    </span>
                    {subject && <CopyId value={subject.entity_id} />}
                  </p>
                  <p className="audit-meta">
                    <time dateTime={entry.at} title={fullTime(entry.at)}>
                      {relativeTime(entry.at)}
                    </time>
                    <span>via {entry.inlet}</span>
                    {entry.session_id && <span>{entry.session_id}</span>}
                  </p>
                  {entry.changes.length > 0 && (
                    <details className="audit-details">
                      <summary>
                        {entry.changes.length} recorded change
                        {entry.changes.length === 1 ? "" : "s"}
                      </summary>
                      <p className="audit-connection">
                        Connection <CopyId value={entry.connection_id} />
                      </p>
                      {entry.changes.map((c) => (
                        <div className="audit-change" key={c.sequence}>
                          <p>
                            <strong>
                              {c.change_kind} · {c.entity_type}
                            </strong>{" "}
                            <CopyId value={c.entity_id} />
                          </p>
                          <dl>
                            {Object.keys(c.after ?? c.before ?? {})
                              .filter(
                                (key) =>
                                  JSON.stringify(c.before?.[key]) !==
                                  JSON.stringify(c.after?.[key]),
                              )
                              .map((key) => (
                                <div key={key}>
                                  <dt>{key.replaceAll("_", " ")}</dt>
                                  <dd>
                                    {c.before && <del>{JSON.stringify(c.before[key] ?? null)}</del>}
                                    {c.before && c.after && " → "}
                                    {c.after && <span>{JSON.stringify(c.after[key] ?? null)}</span>}
                                  </dd>
                                </div>
                              ))}
                          </dl>
                        </div>
                      ))}
                    </details>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        !error && (
          <p className="list-empty">
            {active ? "No activity matches these filters." : "No recorded activity yet."}
          </p>
        )
      )}
      <div className="pagination">
        <span className="muted small">
          {page.total} operation{page.total === 1 ? "" : "s"}
        </span>
        <span className="pagination-buttons">
          <Button disabled={cursor === 0} onClick={() => setCursor(Math.max(0, cursor - 25))}>
            Previous
          </Button>
          <Button
            disabled={page.next_cursor === null}
            onClick={() => setCursor(page.next_cursor ?? 0)}
          >
            Next
          </Button>
        </span>
      </div>
    </div>
  );
}
