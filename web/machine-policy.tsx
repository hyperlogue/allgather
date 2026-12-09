import { useState } from "react";
import type { Machine } from "../shared/contracts.ts";
import { type TowerPolicyRule, towerPolicy } from "../shared/tower-policy.ts";
import { call, mutation } from "./api.ts";
import { Button, ErrorText, IconButton, Select, useAction } from "./ui.tsx";

const actions = { allow: "Allow", ask: "Ask", deny: "Deny" } as const;
const same = (a: TowerPolicyRule[], b: TowerPolicyRule[]) =>
  JSON.stringify(a) === JSON.stringify(b);
const blank = (): TowerPolicyRule => ({
  id: `rule-${crypto.randomUUID().slice(0, 8)}`,
  from: "*",
  to: "*",
  action: "allow",
  created_by: "owner",
  created_at: Date.now(),
});

export function MachinePolicy({ machine, changed }: { machine: Machine; changed: () => void }) {
  const [rules, setRules] = useState(machine.policy),
    [invalid, setInvalid] = useState(""),
    { busy, error, run } = useAction();
  const patch = (index: number, change: Partial<TowerPolicyRule>) =>
    setRules(rules.map((rule, i) => (i === index ? { ...rule, ...change } : rule)));
  const move = (index: number, by: number) => {
    const next = [...rules];
    next.splice(index + by, 0, ...next.splice(index, 1));
    setRules(next);
  };
  const dirty = !same(rules, machine.policy);
  return (
    <form
      className="machine-policy"
      onSubmit={(event) => {
        event.preventDefault();
        const policy = rules.map((rule) => ({
          ...rule,
          from: rule.from.trim(),
          to: rule.to.trim(),
        }));
        const checked = towerPolicy.safeParse(policy);
        if (!checked.success) {
          const issue = checked.error.issues[0];
          const row = typeof issue?.path[0] === "number" ? `Rule ${issue.path[0] + 1}: ` : "";
          setInvalid(`${row}${issue?.message ?? "Invalid policy"}`);
          return;
        }
        setInvalid("");
        void run(async () => {
          await call("machines_update", {
            machine_id: machine.id,
            policy: checked.data,
            expected_revision: machine.revision,
            ...mutation(),
          });
          changed();
        });
      }}
    >
      <h3 className="dialog-heading">Policy for {machine.name}</h3>
      <p className="muted small">
        Rules cover messages and session operations. The first matching rule decides; anything
        unmatched is allowed. Tower also checks its own local rules, which can only restrict further
        and are managed on the machine with <code>tower-cli rules</code>.
      </p>
      <p className="muted small">
        Selectors: <code>*</code>, <code>human</code>, <code>allgather</code>,{" "}
        <code>harness:claude</code>, <code>cwd:~/work</code>, <code>token:NAME</code>, or a session
        ID. <code>*</code> and <code>?</code> are wildcards.
      </p>
      <ErrorText>{invalid || error}</ErrorText>
      {rules.length ? (
        <ol className="policy-rules">
          {rules.map((rule, index) => (
            <li key={rule.id} className="policy-rule">
              <input
                aria-label={`Rule ${index + 1} from`}
                placeholder="From"
                value={rule.from}
                onChange={(event) => patch(index, { from: event.target.value })}
              />
              <input
                aria-label={`Rule ${index + 1} to`}
                placeholder="To"
                value={rule.to}
                onChange={(event) => patch(index, { to: event.target.value })}
              />
              <Select
                aria-label={`Rule ${index + 1} action`}
                value={rule.action}
                onChange={(event) =>
                  patch(index, { action: event.target.value as TowerPolicyRule["action"] })
                }
              >
                {Object.entries(actions).map(([action, label]) => (
                  <option key={action} value={action}>
                    {label}
                  </option>
                ))}
              </Select>
              <Button
                className="compact"
                disabled={index === 0}
                aria-label={`Move rule ${index + 1} up`}
                onClick={() => move(index, -1)}
              >
                Up
              </Button>
              <Button
                className="compact"
                disabled={index === rules.length - 1}
                aria-label={`Move rule ${index + 1} down`}
                onClick={() => move(index, 1)}
              >
                Down
              </Button>
              <IconButton
                icon="close"
                label={`Remove rule ${index + 1}`}
                onClick={() => setRules(rules.filter((_, i) => i !== index))}
              />
            </li>
          ))}
        </ol>
      ) : (
        <p className="list-empty">No rules. Allgather allows everything on this machine.</p>
      )}
      <div className="actions">
        <Button className="spacer" onClick={() => setRules([...rules, blank()])}>
          Add rule
        </Button>
        <Button disabled={busy || !dirty} onClick={() => setRules(machine.policy)}>
          Discard
        </Button>
        <Button type="submit" variant="primary" disabled={busy || !dirty}>
          Save policy
        </Button>
      </div>
    </form>
  );
}
