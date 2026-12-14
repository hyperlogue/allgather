import type { DocComment, DocThread } from "../shared/docs.ts";
import type { Workspace } from "./workspace.ts";

interface Review {
  docId: string;
  sessionId: string;
  threads: Map<string, string>;
  standalone: boolean;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
}

const idleTimeout = 15 * 60 * 1000;

export class DocReviewActivity {
  private active = new Set<Review>();
  constructor(private w: Workspace) {}

  fetched(docId: string, sessionId: string, threads: DocThread[], comments: DocComment[] = []) {
    const pending = new Map<string, string>();
    for (const thread of threads) {
      const last = thread.comments.at(-1);
      if (thread.status === "open" && last?.author.role === "human")
        pending.set(thread.id, last.id);
    }
    const standalone = comments.some((comment) => comment.author.role === "human");
    if (!pending.size && !standalone) return;
    const now = this.w.clock().getTime();
    const previous = [...this.active].find(
      (review) => review.docId === docId && review.sessionId === sessionId,
    );
    if (previous) this.remove(previous);
    const recent = previous && previous.expires > now ? previous : undefined;
    const ids = recent?.threads ?? new Map<string, string>();
    let changed = standalone && !recent?.standalone;
    for (const [id, comment] of pending) {
      if (ids.get(id) !== comment) changed = true;
      ids.set(id, comment);
    }
    const review: Review = {
      docId,
      sessionId,
      threads: ids,
      standalone: standalone || !!recent?.standalone,
      expires: now + idleTimeout,
      timer: setTimeout(() => {
        this.remove(review);
        this.w.onChange(`doc:${docId}`);
      }, idleTimeout),
    };
    review.timer.unref();
    this.active.add(review);
    if (changed) this.w.onChange(`doc:${docId}`);
  }

  current(docId: string, threads: DocThread[]) {
    const result: { sessionId: string; threadIds: string[] }[] = [];
    for (const review of this.active) {
      if (review.docId !== docId) continue;
      if (review.expires <= this.w.clock().getTime()) {
        this.remove(review);
        continue;
      }
      if (this.w.access.restricted && !this.w.access.session(review.sessionId)) continue;
      const threadIds = [];
      for (const thread of threads) {
        const comment = review.threads.get(thread.id);
        if (!comment || thread.status !== "open") continue;
        const index = thread.comments.findIndex((item) => item.id === comment);
        if (
          index < 0 ||
          thread.comments.some((item, i) => i > index && item.author.sessionId === review.sessionId)
        )
          continue;
        threadIds.push(thread.id);
      }
      if (threadIds.length || review.standalone)
        result.push({ sessionId: review.sessionId, threadIds });
    }
    return result;
  }

  release(ids: string[], sessionId?: string) {
    for (const review of this.active) {
      if (sessionId && review.sessionId !== sessionId) continue;
      for (const id of ids) review.threads.delete(id);
      if (!review.threads.size && !review.standalone) this.remove(review);
    }
  }

  clear(docId?: string) {
    for (const review of this.active) if (!docId || review.docId === docId) this.remove(review);
  }

  private remove(review: Review) {
    clearTimeout(review.timer);
    this.active.delete(review);
  }
}
