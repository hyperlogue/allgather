import type { AgentSession, Assignment, Role } from "../shared/contracts.ts";
import { Select } from "./ui.tsx";
export const parseAssignment = (s: string): Assignment | null =>
  !s
    ? null
    : s === "owner:owner"
      ? { kind: "owner", id: "owner" }
      : { kind: s.startsWith("role:") ? "role" : "session", id: s.slice(s.indexOf(":") + 1) };
export function AssignmentField({
  value,
  set,
  roles,
  sessions,
}: {
  value: string;
  set: (s: string) => void;
  roles: Role[];
  sessions: AgentSession[];
}) {
  return (
    <label>
      Assigned to
      <Select value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Unassigned</option>
        <option value="owner:owner">Owner</option>
        {roles.map((r) => (
          <option key={r.id} value={`role:${r.id}`}>
            {r.name} · role
          </option>
        ))}
        {sessions.map((s) => (
          <option key={s.id} value={`session:${s.id}`}>
            {s.label ?? s.id} · session
          </option>
        ))}
      </Select>
    </label>
  );
}
