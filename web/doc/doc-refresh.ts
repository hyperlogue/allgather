import type { QueryClient } from "@tanstack/react-query";
import type { DocComment, DocDetail } from "../../shared/docs.ts";

const pending = new WeakMap<QueryClient, Map<string, Promise<void>>>();

export function refreshDoc(client: QueryClient, id: string) {
  let requests = pending.get(client);
  if (!requests) {
    requests = new Map();
    pending.set(client, requests);
  }
  const existing = requests.get(id);
  if (existing) return existing;
  const refresh = new Promise<void>((resolve) => setTimeout(resolve, 80)).then(() => {
    requests.delete(id);
    return client.invalidateQueries({ queryKey: ["doc", id] });
  });
  requests.set(id, refresh);
  return refresh;
}

export function showEditedComment(client: QueryClient, original: DocComment, saved: DocComment) {
  const queryKey = ["doc", saved.docId];
  void client.cancelQueries({ queryKey, exact: true });
  client.setQueryData<DocDetail>(queryKey, (detail) => {
    if (!detail) return detail;
    if (saved.threadId === null) {
      return {
        ...detail,
        events: detail.events.map((event) =>
          event.comment === original ? { ...event, comment: saved } : event,
        ),
      };
    }
    return {
      ...detail,
      threads: detail.threads.map((thread) => {
        if (thread.id !== saved.threadId || !thread.comments.includes(original)) return thread;
        return {
          ...thread,
          comments: thread.comments.map((comment) => (comment === original ? saved : comment)),
        };
      }),
    };
  });
  void refreshDoc(client, saved.docId);
}
