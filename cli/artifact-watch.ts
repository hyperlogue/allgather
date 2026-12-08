import type { ArtifactWatchResult } from "../shared/artifacts.ts";
import { watcherName } from "../shared/contracts.ts";
import type { Client } from "./client.ts";

export function watchOperator(client: Client) {
  return client.operator.session_id
    ? client.operator
    : { ...client.operator, operator_kind: "user" as const };
}

export function watcherIdentity(client: Client, name?: string) {
  if (client.operator.session_id) {
    if (name !== undefined) throw new Error("--name applies only to watches without a session");
    return {};
  }
  if (name !== undefined && !watcherName.safeParse(name).success)
    throw new Error(
      "--name takes 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit",
    );
  return {
    operator_kind: "user" as const,
    watcher_pid: process.pid,
    ...(name === undefined ? {} : { watcher_name: name }),
  };
}

export async function watchArtifact(
  client: Client,
  id: string,
  seconds: number,
  watcher: Record<string, unknown> = {},
): Promise<ArtifactWatchResult> {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds * 1000 > 2147483647)
    throw new Error("--timeout must be nonnegative seconds within 24 days");
  const timeout = seconds ? Math.max(1, Math.ceil(seconds * 1000)) : 0;
  const response = await client.request(
    `/api/docs/${encodeURIComponent(id)}/watch`,
    { ...watchOperator(client), ...watcher, timeout_ms: timeout },
    {
      stream: true,
      ...(timeout ? { signal: AbortSignal.timeout(timeout + 5000) } : {}),
    },
  );
  if (!response.headers.get("content-type")?.startsWith("text/event-stream"))
    throw new Error("Backend did not return an SSE watch stream");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing watch stream");
  const decoder = new TextDecoder();
  let pending = "",
    event = "",
    eventBytes = 0,
    data: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Watch disconnected before a result; retry watch");
      pending += decoder.decode(chunk.value, { stream: true });
      if (pending.length > 1024 * 1024) throw new Error("Watch event exceeds size limit");
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        eventBytes += line.length;
        if (eventBytes > 1024 * 1024) throw new Error("Watch event exceeds size limit");
        if (line === "") {
          if (event === "error")
            throw new Error(JSON.parse(data.join("\n")).message ?? "Watch failed");
          if (event === "result") {
            const value = JSON.parse(data.join("\n"));
            if (
              !value ||
              !["comments", "trashed", "timeout", "superseded", "cancelled", "deleted"].includes(
                value.result,
              )
            )
              throw new Error("Invalid watch result");
            return value as ArtifactWatchResult;
          }
          event = "";
          eventBytes = 0;
          data = [];
        } else if (line.startsWith("event:")) event = line.slice(6).trimStart();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
