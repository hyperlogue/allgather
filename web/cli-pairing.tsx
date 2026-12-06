import { useCallback, useEffect, useState } from "react";
import {
  type PermissionMode,
  type PermissionModes,
  permissions,
  type Scope,
} from "../shared/permissions.ts";
import type { ResourceGrants } from "../shared/resource-grants.ts";
import { request } from "./api.ts";
import { Category, ResourceCategory } from "./permission-picker.tsx";
import { Button, ErrorText, useAction } from "./ui.tsx";

interface PairingRow {
  pairing_id: string;
  name: string;
  state: "open" | "claimed" | "connected" | "expired" | "closed";
}
export interface CliGrantOptions {
  pairings: PairingRow[];
  scopes: Scope[];
  projects: { id: string; name: string }[];
  machines: { id: string; name: string }[];
}
export interface CliGrant {
  name: string;
  modes: PermissionModes;
  resources: ResourceGrants;
}
export const defaultModes = (scopes: Scope[]): PermissionModes =>
  Object.fromEntries(
    scopes
      .filter((scope) => permissions[scope].defaultAllowed || permissions[scope].approval)
      .map((scope) => [scope, permissions[scope].approval ? "approval" : "allow"]),
  );
export function CliGrantPicker({
  options,
  value,
  change,
}: {
  options: CliGrantOptions;
  value: CliGrant;
  change: (next: CliGrant) => void;
}) {
  const categories = new Map<string, Scope[]>();
  for (const scope of options.scopes) {
    const category = permissions[scope].category;
    categories.set(category, [...(categories.get(category) ?? []), scope]);
  }
  const setModes = (scopes: Scope[], mode: PermissionMode | "deny") => {
    const next = { ...value.modes };
    for (const scope of scopes)
      if (
        mode === "deny" ||
        (mode === "approval" && !permissions[scope].approval && !permissions[scope].defaultAllowed)
      )
        delete next[scope];
      else next[scope] = mode === "approval" && permissions[scope].approval ? "approval" : "allow";
    change({ ...value, modes: next });
  };
  const setResources = (resources: Partial<ResourceGrants>) =>
    change({ ...value, resources: { ...value.resources, ...resources } });
  return (
    <>
      <label>
        CLI connection name
        <input
          maxLength={160}
          placeholder="Development CLI"
          value={value.name}
          onChange={(event) => change({ ...value, name: event.target.value })}
        />
      </label>
      <p className="tree-label">What it can do</p>
      <div className="permission-tree">
        {[...categories].map(([label, scopes]) => (
          <Category
            key={label}
            label={label}
            scopes={scopes}
            modes={value.modes}
            change={setModes}
          />
        ))}
      </div>
      <p className="tree-label">What it can reach</p>
      <div className="permission-tree">
        <ResourceCategory
          title="Projects"
          items={options.projects}
          selected={value.resources.project_ids}
          change={(project_ids) => setResources({ project_ids })}
        />
        <ResourceCategory
          title="Machines"
          items={options.machines}
          selected={value.resources.machine_ids}
          change={(machine_ids) => setResources({ machine_ids })}
        />
        <label className="permission-choice">
          <input
            type="checkbox"
            checked={value.resources.unassigned}
            onChange={(event) => setResources({ unassigned: event.target.checked })}
          />
          <span>Unassigned — records with no project</span>
        </label>
      </div>
      <p className="muted small">
        This CLI stays signed in until you revoke it in Registered clients.
      </p>
    </>
  );
}
export function CliPairing({ changed, refresh = 0 }: { changed: () => void; refresh?: number }) {
  const [options, setOptions] = useState<CliGrantOptions | null>(null);
  const { busy, error, run } = useAction();
  const load = useCallback(async () => {
    setOptions(await request<CliGrantOptions>("/api/cli/pairings"));
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh the pairing list when server updates arrive.
  useEffect(() => {
    void run(load);
  }, [load, run, refresh]);
  return (
    <section className="panel cli-pairing">
      <h3>Connect the CLI</h3>
      <p className="muted">Run this on the machine, then open the approval link it prints.</p>
      <pre>allgather login {location.origin}</pre>
      <p className="hint">
        You choose the CLI's access when approving. Add <code>--tower</code> to also pair Tower on
        that machine, or <code>--tower-only</code> to pair only Tower.
      </p>
      <ErrorText>{error}</ErrorText>
      {!!options?.pairings.length && (
        <ul className="list pairing-recent">
          {options.pairings.slice(0, 5).map((row) => (
            <li key={row.pairing_id}>
              <div className="list-main">
                <div className="list-title">
                  <span>{row.name}</span>
                </div>
                <div className="list-meta">
                  <span>{row.state}</span>
                </div>
              </div>
              {["open", "claimed"].includes(row.state) && (
                <Button
                  className="compact"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await request(`/api/cli/pairings/${row.pairing_id}/revoke`, {});
                      await load();
                      changed();
                    })
                  }
                >
                  Cancel login
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
