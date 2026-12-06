import { useEffect, useState } from "react";
import { noResources } from "../shared/resource-grants.ts";
import type { MachineScope } from "../shared/tower-acp.ts";
import { request } from "./api.ts";
import {
  type CliGrant,
  type CliGrantOptions,
  CliGrantPicker,
  defaultModes,
} from "./cli-pairing.tsx";
import { towerScopeLabels } from "./tower-enrollment.tsx";
import { Banner, Brand, Button, ErrorText, LoginFrame, useAction } from "./ui.tsx";

interface LoginInfo {
  login_id: string;
  device: { hostname: string; platform: string };
  cli: boolean;
  tower: {
    state: "none" | "same" | "other";
    origin?: string;
    host_id?: string;
    machine: { id: string; name: string } | null;
  } | null;
  state: "pending" | "approved" | "denied" | "exchanged" | "expired";
  expires_at: string;
  server_url: string;
}
interface Approved {
  approval_code: string;
  expires_at: string;
}
export function CliLoginApproval() {
  const id = location.pathname.split("/").at(-1) ?? "";
  const [info, setInfo] = useState<LoginInfo | null>(null);
  const [options, setOptions] = useState<CliGrantOptions | null>(null);
  const [grant, setGrant] = useState<CliGrant>({ name: "", modes: {}, resources: noResources });
  const [pairTower, setPairTower] = useState(true);
  const [towerScopes, setTowerScopes] = useState<MachineScope[]>(["read", "send"]);
  const [approved, setApproved] = useState<Approved | null>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => {
    void run(async () => {
      const [login, choices] = await Promise.all([
        request<LoginInfo>(`/api/cli/logins/${encodeURIComponent(id)}`),
        request<CliGrantOptions>("/api/cli/pairings"),
      ]);
      setInfo(login);
      setOptions(choices);
      setGrant({
        name: `CLI on ${login.device.hostname}`.slice(0, 160),
        modes: defaultModes(choices.scopes),
        resources: noResources,
      });
    });
  }, [id, run]);
  const approve = () =>
    void run(async () => {
      if (!info) return;
      setApproved(
        await request<Approved>(`/api/cli/logins/${encodeURIComponent(id)}/approve`, {
          ...(info.cli
            ? {
                cli: {
                  name: grant.name.trim(),
                  scopes: Object.keys(grant.modes),
                  resource_grants: grant.resources,
                  permission_modes: grant.modes,
                },
              }
            : {}),
          ...(info.tower && pairTower
            ? {
                tower: {
                  scopes: towerScopes,
                  ...(info.tower.machine ? { machine_id: info.tower.machine.id } : {}),
                },
              }
            : {}),
        }),
      );
    });
  const deny = () =>
    void run(async () => {
      await request(`/api/cli/logins/${encodeURIComponent(id)}/deny`, {});
      setInfo((previous) => previous && { ...previous, state: "denied" });
    });
  const towerRequested = !!info?.tower;
  const nothing = !!info && !info.cli && !(towerRequested && pairTower);
  return (
    <LoginFrame wide>
      <Brand />
      <h1>Approve CLI login</h1>
      <ErrorText>{error}</ErrorText>
      {!info && !error && <p>Reading login request…</p>}
      {info && approved && (
        <div className="notice cli-pairing-code" aria-live="polite">
          <p>Paste this approval code into the terminal on {info.device.hostname}:</p>
          <textarea readOnly aria-label="Approval code" value={approved.approval_code} />
          <div className="actions">
            <Button
              variant="primary"
              onClick={() =>
                void run(async () => {
                  await navigator.clipboard.writeText(approved.approval_code);
                  setCopied(true);
                })
              }
            >
              {copied ? "Copied" : "Copy approval code"}
            </Button>
          </div>
          <p className="muted small">
            The code works once, only in the terminal that started this login, until{" "}
            {new Date(approved.expires_at).toLocaleTimeString()}.
          </p>
        </div>
      )}
      {info && !approved && info.state !== "pending" && (
        <p>
          {info.state === "denied"
            ? "This login was denied."
            : info.state === "expired"
              ? "This login request expired. Run allgather login again."
              : "This login was already approved. Run allgather login again if you lost the code."}
        </p>
      )}
      {info && options && !approved && info.state === "pending" && (
        <>
          <div className="login-device">
            <p>
              A terminal reporting itself as <strong>{info.device.hostname}</strong> (
              {info.device.platform}) asks to sign in to <code>{info.server_url}</code>.
            </p>
            <p className="muted small">
              Approve only if you just ran <code>allgather login</code> there. The device name is
              reported by the terminal.
            </p>
          </div>
          {info.cli && (
            <section className="login-section">
              <h2>CLI access</h2>
              <CliGrantPicker options={options} value={grant} change={setGrant} />
            </section>
          )}
          {info.tower && (
            <section className="login-section">
              <h2>Tower on this machine</h2>
              {info.tower.state === "other" && (
                <Banner>
                  Tower there reports a connection to {info.tower.origin}. Pairing moves it to this
                  server.
                </Banner>
              )}
              {info.tower.machine && (
                <p className="muted small">
                  Re-pairs the existing node {info.tower.machine.name}; its earlier keys are
                  replaced.
                </p>
              )}
              {info.cli && (
                <label className="permission-choice">
                  <input
                    type="checkbox"
                    checked={pairTower}
                    onChange={(event) => setPairTower(event.target.checked)}
                  />
                  <span>Pair Tower too</span>
                </label>
              )}
              {pairTower && (
                <fieldset>
                  <legend>Allow this node to</legend>
                  {(Object.keys(towerScopeLabels) as MachineScope[]).map((scope) => (
                    <label key={scope} className="permission-choice">
                      <input
                        type="checkbox"
                        checked={towerScopes.includes(scope)}
                        onChange={(event) =>
                          setTowerScopes((previous) =>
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
              )}
            </section>
          )}
          <div className="actions login-actions">
            <Button disabled={busy} onClick={deny}>
              Deny
            </Button>
            <Button
              variant="primary"
              disabled={
                busy ||
                nothing ||
                (info.cli && (!grant.name.trim() || !Object.keys(grant.modes).length)) ||
                (towerRequested && pairTower && !towerScopes.length)
              }
              onClick={approve}
            >
              Approve
            </Button>
          </div>
        </>
      )}
    </LoginFrame>
  );
}
