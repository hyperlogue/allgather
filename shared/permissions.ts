const permission = (category: string, label: string, defaultAllowed = false, approval = false) => ({
  category,
  label,
  defaultAllowed,
  approval,
});

export const permissions = {
  "tasks:read": permission("Tasks", "Read tasks and comments", true),
  "tasks:write": permission("Tasks", "Create and update tasks, comments, blockers and links", true),
  "projects:read": permission("Projects", "Read projects", true),
  "projects:write": permission("Projects", "Create, edit, archive and restore projects"),
  "projects:delete": permission(
    "Unrecoverable operations",
    "Permanently delete projects and their work",
  ),
  "repositories:read": permission(
    "Repositories",
    "Read repository settings and project mappings",
    true,
  ),
  "repositories:write": permission("Repositories", "Configure repositories and project mappings"),
  "repositories:sync": permission(
    "Repositories",
    "Fetch history and rebuild the local history cache",
  ),
  "commits:read": permission("Repositories", "Read commits and Git activity", true),
  "sessions:read": permission(
    "Sessions",
    "Read machines, checkouts, sessions and command status",
    true,
  ),
  "sessions:send": permission("Sessions", "Send messages to sessions through Tower"),
  "sessions:inbox": permission("Sessions", "Read selected session inboxes from a non-agent CLI"),
  "sessions:identity": permission("Sessions", "Declare local agent identities and assign roles"),
  "sessions:launch": permission("Sessions", "Launch a coding agent on a machine", false, true),
  "sessions:prompt": permission("Sessions", "Send work to a running coding agent", false, true),
  "sessions:stop": permission("Sessions", "Stop an agent turn or execution", false, true),
  "sessions:resume": permission("Sessions", "Resume an earlier managed conversation", false, true),
  "sessions:configure": permission("Sessions", "Change a managed agent's configuration"),
  "sessions:reply": permission("Sessions", "Answer native agent questions and permission requests"),
  "sessions:reconcile": permission("Sessions", "Reconcile uncertain command outcomes"),
  "sessions:assets": permission("Sessions", "Upload session assets"),
  "transcripts:read": permission("Transcripts", "Read retained agent conversations", true),
  "transcripts:import": permission("Transcripts", "Import historical conversations"),
  "docs:read": permission("Library", "Read documents, publications and discussions", true),
  "docs:contribute": permission(
    "Library",
    "Create documents, edit Pages, organize tags and discuss work",
    true,
  ),
  "docs:publish": permission("Library", "Publish immutable doc content as an agent"),
  "docs:manage": permission("Library", "Recover documents and manage discussion threads"),
  "docs:purge": permission(
    "Unrecoverable operations",
    "Move to Trash, keep the latest version as a new document, and permanently delete trashed documents",
  ),
  "docs:notify": permission("Library", "Manage agent notification subscriptions"),
  admin: permission("Administration", "Administrative API access, including execution and backups"),
} as const;
export type Scope = keyof typeof permissions;
export const scopes = Object.keys(permissions) as Scope[];

export type PermissionMode = "allow" | "approval";
export type PermissionModes = Partial<Record<Scope, PermissionMode>>;

export function effectiveScopes(issued: readonly string[], granted: readonly string[]): Scope[] {
  const candidates = issued.includes("admin") && !granted.includes("admin") ? granted : issued;
  return candidates.filter(
    (scope): scope is Scope =>
      scopes.includes(scope as Scope) &&
      (issued.includes(scope) || (scope !== "admin" && issued.includes("admin"))) &&
      (granted.includes(scope) || (scope !== "admin" && granted.includes("admin"))),
  );
}
