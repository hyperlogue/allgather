export const liveDomains = [
  "projects",
  "tasks",
  "sessions",
  "roles",
  "machines",
  "docs",
  "repositories",
  "storage",
  "approvals",
  "access",
  "activity",
] as const;
export type LiveDomain = (typeof liveDomains)[number];
export type LiveTopic =
  | LiveDomain
  | `task:${string}`
  | `session:${string}`
  | `transcript:${string}`
  | `doc:${string}`;
export type LiveTopics = readonly [LiveTopic, ...LiveTopic[]];
export type LiveChange = { topics: LiveTopic[] } | { all: true };
export const liveChangeTopicLimit = 200;

export function liveChangeTopics(data: unknown): LiveTopic[] | null {
  try {
    const change = typeof data === "string" ? JSON.parse(data) : data;
    return change && Array.isArray(change.topics) && !change.all
      ? change.topics.filter((topic: unknown): topic is LiveTopic => typeof topic === "string")
      : null;
  } catch {
    return null;
  }
}
