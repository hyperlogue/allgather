import { Database } from "bun:sqlite";
import { join } from "node:path";
import { AppError } from "../shared/contracts.ts";
import { activeBrowserSession } from "./browser-auth.ts";
import {
  independentRead,
  type ReadRequest,
  type ReadResponse,
  type ReadSettings,
} from "./read-pool.ts";
import { Workspace } from "./workspace.ts";

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<ReadSettings | ReadRequest>) => void;
  postMessage(message: ReadResponse): void;
};
let workspace: Workspace;
scope.onmessage = ({ data }) => {
  if ("dataDir" in data) {
    const db = new Database(join(data.dataDir, "allgather.sqlite"), {
      readonly: true,
      strict: true,
    });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
    workspace = new Workspace(db, undefined, undefined, { ...data, readOnly: true });
    return;
  }
  const { name, input, principal } = data;
  try {
    const result = workspace.db
      .transaction(() => {
        if (!independentRead(name)) throw new Error("Operation requires the writer");
        const binding = principal.auth_binding;
        if (
          binding &&
          !(binding.kind === "browser"
            ? activeBrowserSession(workspace.db, binding.hash)
            : workspace.one(
                "SELECT 1 FROM oauth_tokens WHERE hash=? AND grant_id=? AND client_id=? AND revoked=0 AND expires>?",
                binding.hash,
                principal.grant_id ?? null,
                principal.id,
                workspace.now(),
              ))
        )
          throw new AppError("unauthorized", "Access expired or revoked", 401);
        return workspace.execute(name, input, principal);
      })
      .deferred();
    scope.postMessage({ result });
  } catch (error) {
    if (error instanceof AppError) {
      const { code, message, status, details } = error;
      scope.postMessage({ error: { code, message, status, details } });
    } else {
      console.error("Database read failed", name, error instanceof Error ? error.name : "Error");
      scope.postMessage({
        error: { code: "internal_error", message: "Internal server error", status: 500 },
      });
    }
  }
};
