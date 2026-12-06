const units: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86400],
  ["month", 30 * 86400],
  ["week", 7 * 86400],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
];
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export function relativeTime(value: string, now = Date.now()) {
  const seconds = (Date.parse(value) - now) / 1000;
  if (Number.isNaN(seconds)) return "";
  if (Math.abs(seconds) < 45) return "just now";
  for (const [unit, size] of units)
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  return relative.format(Math.round(seconds / 60), "minute");
}
export function fullTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}
const nouns: [string, string][] = [
  ["task_comments_", "Task comment"],
  ["artifact_threads_", "Artifact thread"],
  ["artifact_comments_", "Artifact comment"],
  ["transcript_", "Transcript"],
  ["tasks_", "Task"],
  ["projects_", "Project"],
  ["repositories_", "Repository"],
  ["artifacts_", "Artifact"],
  ["sessions_", "Session"],
  ["session_", "Session"],
  ["machines_", "Machine"],
  ["roles_", "Role"],
  ["links_", "Link"],
  ["checkouts_", "Checkout"],
];
export function operationParts(operation: string) {
  for (const [prefix, noun] of nouns)
    if (operation.startsWith(prefix))
      return { noun, verb: operation.slice(prefix.length).replaceAll("_", " ") };
  return { noun: "", verb: operation.replaceAll("_", " ") };
}
