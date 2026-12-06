import { useCallback, useEffect, useState } from "react";
import type { Machine } from "../shared/contracts.ts";
import type { MachineScope } from "../shared/tower-acp.ts";
import { request } from "./api.ts";
import { CopyId } from "./copy-id.tsx";
import { Banner, Brand, Button, ErrorText, LoginFrame, Select, useAction } from "./ui.tsx";

export const towerScopeLabels: Record<MachineScope, string> = {
  read: "Read status and the repository catalog; report checkout observations",
  send: "Send messages to local sessions",
  "acp:control":
    "Launch and control managed agents, collect their transcripts, and answer native permission requests",
  "terminal:control": "Launch named coding agents in terminals and stop those runtimes",
};
interface Invitation {
  invitation_id: string;
  machine_id: string | null;
  node_label: string | null;
  scopes: MachineScope[];
  granted_scopes: MachineScope[] | null;
  state: string;
  expires_at: string;
  enrollment_id: string | null;
}
interface Issued {
  invitation_id: string;
  pairing_code: string;
  expires_at: string;
  server_url: string;
}
export function TowerPairing({ machines, changed }: { machines: Machine[]; changed: () => void }) {
  const [machine, setMachine] = useState(""),
    [label, setLabel] = useState(""),
    [scopes, setScopes] = useState<MachineScope[]>(["read", "send"]);
  const [issued, setIssued] = useState<Issued | null>(null),
    [rows, setRows] = useState<Invitation[]>([]);
  const { busy, error, run } = useAction();
  const load = useCallback(
    async () => setRows(await request<Invitation[]>("/api/tower/invitations")),
    [],
  );
  useEffect(() => {
    void run(load);
  }, [load, run]);
  useEffect(() => {
    if (!issued) return;
    const timer = setInterval(() => void run(load), 2000);
    return () => clearInterval(timer);
  }, [issued, load, run]);
  const current = issued ? rows.find((row) => row.invitation_id === issued.invitation_id) : null;
  const usable =
    issued &&
    Date.parse(issued.expires_at) > Date.now() &&
    (!current || ["open", "claimed"].includes(current.state));
  return (
    <section className="pairing">
      <h3 className="dialog-heading">Pair a Tower node</h3>
      <p className="muted">
        Create a code here, then use it on the development machine. The code expires after ten
        minutes and pairs one node.
      </p>
      <ErrorText>{error}</ErrorText>
      {issued ? (
        <>
          {usable ? (
            <>
              <p>Run this command on the target machine:</p>
              <pre className="pairing-command">
                tower-cli login {issued.server_url} {issued.pairing_code}
              </pre>
              <textarea readOnly aria-label="Pairing code" value={issued.pairing_code} />
              <Button
                onClick={() =>
                  void run(() =>
                    navigator.clipboard.writeText(
                      `tower-cli login ${issued.server_url} ${issued.pairing_code}`,
                    ),
                  )
                }
              >
                Copy pairing command
              </Button>
              <p className="muted small">
                Expires {new Date(issued.expires_at).toLocaleTimeString()}. No second browser
                approval is needed.
              </p>
              <Button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await request(`/api/tower/invitations/${issued.invitation_id}/revoke`, {});
                    await load();
                  })
                }
              >
                Cancel code
              </Button>
            </>
          ) : (
            <p>
              Pairing {current?.state ?? "expired"}.{" "}
              {current?.state === "confirmed"
                ? "The machine saved its credential."
                : "Create another code if needed."}
            </p>
          )}
          {current?.granted_scopes && (
            <p>
              Granted: {current.granted_scopes.join(", ")}. Local Tower restrictions still apply.
            </p>
          )}
          <Button disabled={busy} onClick={() => setIssued(null)}>
            Create another code
          </Button>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              setIssued(
                await request<Issued>("/api/tower/invitations", {
                  node_label: label.trim() || undefined,
                  machine_id: machine || undefined,
                  scopes,
                }),
              );
              await load();
              changed();
            });
          }}
        >
          <label>
            Node
            <Select
              value={machine}
              onChange={(event) => {
                setMachine(event.target.value);
                setLabel("");
              }}
            >
              <option value="">New node</option>
              {machines
                .filter((machine) => !!machine.host_id)
                .map((machine) => (
                  <option key={machine.id} value={machine.id}>
                    {machine.name}
                  </option>
                ))}
            </Select>
          </label>
          <label>
            Node name
            <input
              maxLength={160}
              value={label}
              placeholder={machine ? "Keep the current name" : "Optional name"}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <fieldset>
            <legend>Allow this node to</legend>
            {(Object.keys(towerScopeLabels) as MachineScope[]).map((scope) => (
              <label key={scope} className="permission-choice">
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) =>
                    setScopes((previous) =>
                      event.target.checked
                        ? [...previous, scope]
                        : previous.filter((value) => value !== scope),
                    )
                  }
                />
                <span>{towerScopeLabels[scope]}</span>
              </label>
            ))}
          </fieldset>
          <p className="hint">
            Managed control also needs local acp:control permission in Tower. Terminal launch needs
            local terminal:control permission. An existing node must be selected before re-pairing.
          </p>
          {machine && (
            <Banner>
              Confirmation replaces this node's earlier keys. Its identity, local checkouts, and
              cached policy remain.
            </Banner>
          )}
          <div className="pairing-submit">
            <Button type="submit" variant="primary" disabled={busy || !scopes.length}>
              Create pairing code
            </Button>
          </div>
        </form>
      )}
      {rows
        .filter(
          (row) =>
            ["open", "claimed"].includes(row.state) && row.invitation_id !== issued?.invitation_id,
        )
        .map((row) => (
          <div className="section-line" key={row.invitation_id}>
            <span>
              {row.node_label ?? "Tower node"} · {row.state}
            </span>
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await request(`/api/tower/invitations/${row.invitation_id}/revoke`, {});
                  await load();
                })
              }
            >
              Cancel code
            </Button>
          </div>
        ))}
    </section>
  );
}
export function TowerEnrollmentView() {
  const id = location.pathname.split("/").at(-1)!;
  const [info, setInfo] = useState<{
    host_id: string;
    tower_version: string;
    node_label: string;
    scopes: MachineScope[];
    state: string;
    expires_at: string;
  } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    const load = () =>
      void request<NonNullable<typeof info>>(`/api/tower/enrollments/${encodeURIComponent(id)}`)
        .then((info) => {
          if (live) setInfo(info);
        })
        .catch((error) => {
          if (live) setError(error.message);
        });
    load();
    const timer = setInterval(load, 2000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [id]);
  return (
    <LoginFrame>
      <Brand />
      <h1>Tower pairing status</h1>
      <ErrorText>{error}</ErrorText>
      {info ? (
        <>
          <dl className="meta-grid login-facts">
            <dt>Node</dt>
            <dd>
              <strong>{info.node_label}</strong>
            </dd>
            <dt>Status</dt>
            <dd>
              <span
                className={`sync-badge ${info.state === "confirmed" ? "ready" : info.state === "approved" ? "running" : "stale"}`}
              >
                {info.state}
              </span>
            </dd>
            <dt>Host</dt>
            <dd>
              <CopyId value={info.host_id} />
            </dd>
            <dt>Tower</dt>
            <dd>{info.tower_version}</dd>
          </dl>
          <p className="tree-label">Granted access</p>
          <ul className="login-scopes">
            {info.scopes.map((scope) => (
              <li key={scope}>{towerScopeLabels[scope]}</li>
            ))}
          </ul>
          <p className="login-status">
            {info.state === "confirmed"
              ? "The machine saved its credential and completed pairing."
              : info.state === "approved"
                ? "The code authorized this node. Return to the terminal to finish saving the credential."
                : "This setup cannot continue. Create a new code from Development machines if needed."}
          </p>
          <a className="login-link" href="/?view=sessions&action=machines">
            Open development machines
          </a>
        </>
      ) : (
        !error && <p>Reading pairing status…</p>
      )}
    </LoginFrame>
  );
}
