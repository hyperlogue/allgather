import { useEffect, useState } from "react";
import type { LiveTopic } from "../shared/live-topics.ts";
import { liveEvents } from "./live-events.ts";

export const liveIntervals = { fast: 2000, normal: 10000 } as const;
const resumeGraceMs = 300;
export type LiveInterest = { fast?: readonly LiveTopic[]; normal?: readonly LiveTopic[] };
export interface LiveClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
  visible(): boolean;
}
type Subscription = {
  fast: ReadonlySet<LiveTopic>;
  normal: ReadonlySet<LiveTopic>;
  run: () => void;
  fetched: number;
  throttled: number;
  due: number | null;
  counts: boolean;
  timer: unknown;
};
const browserClock: LiveClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
};

export class LiveUpdates {
  private subscriptions = new Set<Subscription>();
  private pausedUntil = 0;
  private resume: unknown;
  constructor(private clock: LiveClock = browserClock) {}
  subscribe(interest: LiveInterest, run: () => void) {
    const subscription: Subscription = {
      fast: new Set(interest.fast),
      normal: new Set(interest.normal),
      run,
      fetched: this.clock.now(),
      throttled: Number.NEGATIVE_INFINITY,
      due: null,
      counts: false,
      timer: undefined,
    };
    this.subscriptions.add(subscription);
    return () => {
      this.clock.clearTimeout(subscription.timer);
      this.subscriptions.delete(subscription);
    };
  }
  publish(topics: readonly LiveTopic[] | null) {
    if (!topics) {
      this.clock.clearTimeout(this.resume);
      for (const subscription of this.subscriptions)
        this.mark(
          subscription,
          subscription.fetched +
            (subscription.fast.size ? liveIntervals.fast : liveIntervals.normal),
        );
      return;
    }
    for (const subscription of this.subscriptions) {
      const interval = topics.some((topic) => subscription.fast.has(topic))
        ? liveIntervals.fast
        : topics.some((topic) => subscription.normal.has(topic))
          ? liveIntervals.normal
          : null;
      if (interval === null) continue;
      subscription.counts = true;
      this.mark(subscription, subscription.throttled + interval);
    }
  }
  invalidate() {
    for (const subscription of this.subscriptions) this.mark(subscription, 0);
  }
  pause(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + ms);
    for (const subscription of this.subscriptions) this.mark(subscription, this.pausedUntil);
  }
  shown() {
    this.clock.clearTimeout(this.resume);
    this.resume = this.clock.setTimeout(() => {
      for (const subscription of this.subscriptions)
        if (subscription.due !== null) this.schedule(subscription);
    }, resumeGraceMs);
  }
  private mark(subscription: Subscription, due: number) {
    subscription.due = Math.min(subscription.due ?? Number.POSITIVE_INFINITY, due);
    this.schedule(subscription);
  }
  private schedule(subscription: Subscription) {
    this.clock.clearTimeout(subscription.timer);
    subscription.timer = undefined;
    if (subscription.due === null || !this.clock.visible()) return;
    const wait = Math.max(subscription.due, this.pausedUntil) - this.clock.now();
    if (wait > 0) {
      subscription.timer = this.clock.setTimeout(() => this.schedule(subscription), wait);
      return;
    }
    subscription.due = null;
    subscription.fetched = this.clock.now();
    if (subscription.counts) subscription.throttled = subscription.fetched;
    subscription.counts = false;
    subscription.run();
  }
}

export const live = new LiveUpdates();
if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") live.shown();
  });

export const invalidateLive = () => live.invalidate();

export function connectLive(connected?: (value: boolean) => void) {
  return liveEvents({
    ready: () => {
      connected?.(true);
      live.publish(null);
    },
    change: (topics) => live.publish(topics),
    error: () => connected?.(false),
  });
}

export function useLive(interest: LiveInterest) {
  const [revision, setRevision] = useState(0);
  const fast = interest.fast?.join("\n") ?? "",
    normal = interest.normal?.join("\n") ?? "";
  useEffect(
    () =>
      live.subscribe(
        {
          fast: fast ? (fast.split("\n") as LiveTopic[]) : [],
          normal: normal ? (normal.split("\n") as LiveTopic[]) : [],
        },
        () => setRevision((value) => value + 1),
      ),
    [fast, normal],
  );
  return revision;
}
