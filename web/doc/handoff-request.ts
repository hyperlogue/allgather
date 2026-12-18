import type { DocNotification } from "../../shared/docs.ts";
import { runKeyAction } from "./keys.ts";

export interface DocRecipient {
  session_id: string;
  label: string;
  selected: boolean;
  ready: boolean;
  direct_push: boolean;
}

export function handoffAgents(recipients: DocRecipient[], preferred: string | null) {
  const agents = recipients.filter((r) => r.ready);
  const target = agents.find((r) =>
    preferred === null ? r.selected && r.direct_push : r.session_id === preferred,
  );
  return { agents, target };
}

export type HandoffOutcome = { notification: DocNotification };
const unsent: HandoffOutcome = { notification: { state: "none" } };
const waiting = new Map<string, (outcome: HandoffOutcome) => void>();

export const previewRequestedHandoff = (docId: string) => waiting.has(docId);

export function requestHandoff(
  docId: string,
  open: () => boolean = () => runKeyAction("handOff"),
): Promise<HandoffOutcome> {
  settleHandoff(docId, unsent);
  return new Promise((resolve, reject) => {
    waiting.set(docId, resolve);
    if (open()) return;
    waiting.delete(docId);
    reject(new Error("Send to agents is not available for this doc"));
  });
}

export function settleHandoff(docId: string, outcome: HandoffOutcome = unsent) {
  const resolve = waiting.get(docId);
  waiting.delete(docId);
  resolve?.(outcome);
}
