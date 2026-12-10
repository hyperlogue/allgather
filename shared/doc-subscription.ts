import type { DocActor } from "./docs.ts";

export type ListenerRole = "fallback" | "explicit";
export interface WorkerSubscription {
  id: string;
  docId: string;
  listenerId: string;
  grantId?: string;
  actor: DocActor;
  mode: ListenerRole;
}
