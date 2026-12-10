import { useEffect, useState } from "react";
import type { Machine } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { CopyId } from "./copy-id.tsx";
import { Icon } from "./icons.tsx";
import { useLive } from "./live.ts";
import { Button, ErrorText } from "./ui.tsx";

export function MachineConnections({ manage }: { manage: () => void }) {
  const refresh = useLive({ normal: ["machines"] });
  const [machines, setMachines] = useState<Machine[]>([]);
  const [error, setError] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Server events invalidate the machine snapshot.
  useEffect(() => {
    let active = true;
    void call<Machine[]>("machines_list")
      .then((rows) => {
        if (active) {
          setMachines(rows);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [refresh]);
  return (
    <section className="page-section machine-connections" aria-labelledby="machines-title">
      <div className="section-head">
        <div>
          <h2 id="machines-title">Development machines</h2>
          <p>Machines running Tower can host agent sessions and report local checkouts.</p>
        </div>
        <div className="heading-actions">
          <Button onClick={manage}>Manage machines</Button>
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
      {machines.length ? (
        <ul className="list">
          {machines.map((machine) => (
            <li key={machine.id}>
              <span className="machine-icon" aria-hidden="true">
                <Icon name="sessions" />
              </span>
              <div className="list-main">
                <div className="list-title">
                  <span>{machine.name}</span>
                </div>
                <div className="list-meta">
                  <CopyId value={machine.id} />
                </div>
              </div>
              <span className={`machine-status ${machine.connected ? "online" : ""}`}>
                <i className={`presence ${machine.connected ? "running" : "offline"}`} />
                {machine.connected ? "Connected" : "Offline"}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        !error && (
          <p className="list-empty">Pair Tower on a development machine to connect it here.</p>
        )
      )}
    </section>
  );
}
