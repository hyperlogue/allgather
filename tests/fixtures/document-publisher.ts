import { fixtureResources } from "../../scripts/fixture-auth.ts";
import type { Workspace } from "../../server/workspace.ts";
import type { Operation, Principal } from "../../shared/contracts.ts";

export function withFixturePublisher(
  w: Workspace,
  name: Operation,
  input: Record<string, unknown>,
  principal: Principal,
) {
  if (
    principal.kind !== "owner" ||
    !(
      name === "docs_publish" ||
      name === "docs_upload" ||
      (name === "docs_create" && input.kind !== "page")
    )
  )
    return w.dispatch(name, input, principal);
  const publisher: Principal = {
    id: "fixture-publisher",
    kind: "client",
    inlet: "api",
    scopes: ["admin", "docs:publish"],
    resources: fixtureResources,
  };
  return w.dispatch(
    name,
    {
      ...(name === "docs_publish" ? { listen: false } : {}),
      ...input,
      operator_kind: "agent",
      session_id: input.session_id ?? "fixture-publisher",
    },
    publisher,
  );
}
