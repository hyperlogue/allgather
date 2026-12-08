import type { ArtifactNotification } from "../../shared/artifacts.ts";
import { runKeyAction } from "./keys.ts";

export type HandoffOutcome = { notification: ArtifactNotification };
const unsent: HandoffOutcome = { notification: { state: "none" } };
const waiting = new Map<string, (outcome: HandoffOutcome) => void>();

export function requestHandoff(
  artifactId: string,
  open: () => boolean = () => runKeyAction("handOff"),
): Promise<HandoffOutcome> {
  settleHandoff(artifactId, unsent);
  return new Promise((resolve, reject) => {
    waiting.set(artifactId, resolve);
    if (open()) return;
    waiting.delete(artifactId);
    reject(new Error("Send to agents is not available for this artifact"));
  });
}

export function settleHandoff(artifactId: string, outcome: HandoffOutcome = unsent) {
  const resolve = waiting.get(artifactId);
  waiting.delete(artifactId);
  resolve?.(outcome);
}
