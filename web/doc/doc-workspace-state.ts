import "./stored-doc-names.ts";
import type { DocDetail } from "../../shared/docs.ts";
import { type DocLocation, docLocationSearch, readDocLocation } from "./doc-navigation.ts";

const KEY = "r3-workspace-selections-1";
const LIMIT = 64;
function isLocation(value: unknown): value is DocLocation {
  if (!value || typeof value !== "object") return false;
  const { versionSeq, path, representation, threadId } = value as DocLocation;
  const text = (value: unknown) =>
    value === null || (typeof value === "string" && value.length <= 4096);
  return (
    Number.isSafeInteger(versionSeq) &&
    versionSeq! > 0 &&
    text(path) &&
    text(threadId) &&
    ["source", "rendered", "diff", "media"].includes(representation)
  );
}

// Optional, tab-local reading metadata. Never replay a saved thread as a Locate
// action: its original target can belong to a different publication.
export class DocWorkspaceSelections {
  private readonly entries = new Map<string, DocLocation>();
  constructor(private readonly storage: () => Pick<Storage, "getItem" | "setItem"> | null) {
    try {
      const entries: unknown = JSON.parse(storage()?.getItem(KEY) ?? "[]");
      if (Array.isArray(entries))
        for (const entry of entries.slice(-LIMIT))
          if (Array.isArray(entry) && typeof entry[0] === "string" && isLocation(entry[1]))
            this.entries.set(entry[0], entry[1]);
    } catch {
      /* Browser storage is optional. */
    }
  }
  restore(detail: DocDetail, search: string): DocLocation {
    const requested = readDocLocation(detail.kind, search);
    if (detail.kind === "page") return requested;
    const versionSeq = requested.versionSeq ?? detail.versions.at(-1)?.seq ?? null;
    const view = readDocLocation(
      detail.kind,
      docLocationSearch({ versionSeq }),
      this.entries.get(detail.id),
    );
    if (!detail.threads.some((thread) => thread.id === view.threadId)) view.threadId = null;
    return view;
  }
  save(id: string, view: DocLocation) {
    if (!isLocation(view)) return;
    this.entries.delete(id);
    this.entries.set(id, { ...view });
    while (this.entries.size > LIMIT) this.entries.delete(this.entries.keys().next().value!);
    this.flush();
  }
  forget(id: string) {
    this.entries.delete(id);
    this.flush();
  }
  private flush() {
    try {
      this.storage()?.setItem(KEY, JSON.stringify([...this.entries]));
    } catch {
      /* Keep selections in memory when storage is unavailable. */
    }
  }
}
export const docWorkspaceSelections = new DocWorkspaceSelections(() => sessionStorage);
