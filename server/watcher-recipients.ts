import { createHash } from "node:crypto";
import { AppError, type Principal } from "../shared/contracts.ts";

const prefix = "watcher:";
export type WatcherIdentity = { watcher_pid?: unknown; watcher_name?: unknown };
export function isWatcherRecipient(id: string) {
  return id.startsWith(prefix);
}
export function rejectWatcherSession(id: unknown) {
  if (typeof id === "string" && isWatcherRecipient(id))
    throw new AppError("invalid_session", `Session IDs cannot start with ${prefix}`, 400);
}
export function hasWatcherIdentity(a: WatcherIdentity) {
  return a.watcher_pid !== undefined || a.watcher_name !== undefined;
}
export function watcherRecipient(principal: Principal, a: WatcherIdentity) {
  const owner = `${prefix}${createHash("sha256").update(principal.id).digest("hex").slice(0, 24)}`;
  if (typeof a.watcher_name === "string") return `${owner}:name:${a.watcher_name}`;
  if (typeof a.watcher_pid === "number") return `${owner}:pid:${a.watcher_pid}`;
  return null;
}
export function watcherLabel(principal: Principal, a: WatcherIdentity) {
  return `${principal.operator_name ?? principal.id} · ${
    typeof a.watcher_name === "string" ? a.watcher_name : `pid ${a.watcher_pid}`
  }`;
}
