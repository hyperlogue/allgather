import type { DocComment, DocDetail, DocThread } from "../../shared/docs.ts";
import { isUnhandledDocThread as docNeedsAttention } from "../../shared/docs.ts";

export { docNeedsAttention };
export function withSavedComment(detail: DocDetail, comment: DocComment): DocDetail {
  let changed = false;
  const threads = detail.threads.map((note) => {
    // A refetch may already include this comment with a newer edit or delivery stamp.
    if (
      note.id !== comment.threadId ||
      note.comments.slice(1).some((saved) => saved.id === comment.id)
    )
      return note;
    changed = true;
    return {
      ...note,
      comments: [
        {
          ...note.comments[0]!,
        },
        ...[...note.comments.slice(1), comment].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        ),
      ],
    };
  });
  return changed
    ? { ...detail, threads, unhandledCount: threads.filter(docNeedsAttention).length }
    : detail;
}
// Keep freshly posted notes beside the composer until handed off. A human comment
// yields to threads that still need attention, even while that comment is unsent.
function attentionRank(note: DocThread): number {
  if (
    note.comments[0]!.author.role === "human" &&
    note.comments[0]!.sentAt === null &&
    note.comments.slice(1).length === 0 &&
    !note.claim
  )
    return 0;
  if (docNeedsAttention(note)) return 1;
  return note.claim ? 3 : 2;
}
// Newest first within each group; reverse server insertion order breaks equal
// creation-time ties without sorting random IDs or mutating the input.
export function activeDocThreads(threads: DocThread[]): DocThread[] {
  return threads
    .filter((note) => note.status === "open")
    .reverse()
    .sort((a, b) => attentionRank(a) - attentionRank(b) || b.createdAt.localeCompare(a.createdAt));
}
