import { afterAll, afterEach, expect, test } from "bun:test";
import { liveEvents } from "../web/live-events.ts";

class FakeEventSource extends EventTarget {
  static all: FakeEventSource[] = [];
  closed = false;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    super();
    FakeEventSource.all.push(this);
  }
  close() {
    this.closed = true;
  }
}
const page = new EventTarget();
const transition = (type: "pagehide" | "pageshow", persisted: boolean) =>
  page.dispatchEvent(Object.assign(new Event(type), { persisted }));
const saved = {
  BroadcastChannel: globalThis.BroadcastChannel,
  EventSource: globalThis.EventSource,
  add: globalThis.addEventListener,
  remove: globalThis.removeEventListener,
};
Object.assign(globalThis, {
  EventSource: FakeEventSource,
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
});
afterEach(() => {
  FakeEventSource.all = [];
});
afterAll(() =>
  Object.assign(globalThis, {
    EventSource: saved.EventSource,
    addEventListener: saved.add,
    removeEventListener: saved.remove,
  }),
);

test("live events close for the back/forward cache and reconnect when the page is restored", () => {
  const seen: string[] = [];
  const stop = liveEvents({
    ready: () => seen.push("ready"),
    change: () => seen.push("change"),
    error: () => seen.push("error"),
  });
  const [first] = FakeEventSource.all;
  expect(first?.url).toBe("/api/events");
  first?.dispatchEvent(new Event("ready"));
  first?.dispatchEvent(new Event("change"));
  first?.onerror?.();
  expect(seen).toEqual(["ready", "change", "error"]);

  transition("pagehide", true);
  expect(first?.closed).toBe(true);
  transition("pageshow", false);
  expect(FakeEventSource.all).toHaveLength(1);
  transition("pageshow", true);
  expect(FakeEventSource.all).toHaveLength(2);
  transition("pageshow", true);
  expect(FakeEventSource.all).toHaveLength(2);
  const second = FakeEventSource.all[1];
  second?.dispatchEvent(new Event("ready"));
  expect(seen.at(-1)).toBe("ready");

  stop();
  expect(second?.closed).toBe(true);
  transition("pageshow", true);
  expect(FakeEventSource.all).toHaveLength(2);
});

class FakeLocks {
  held = false;
  waiting: (() => void)[] = [];
  async request(_name: string, options: { signal: AbortSignal }, run: () => Promise<void>) {
    if (this.held)
      await new Promise<void>((resolve, reject) => {
        const turn = () => resolve();
        this.waiting.push(turn);
        options.signal.addEventListener("abort", () => {
          this.waiting = this.waiting.filter((next) => next !== turn);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    this.held = true;
    try {
      await run();
    } finally {
      this.held = false;
      this.waiting.shift()?.();
    }
  }
}
class FakeChannel {
  static open = new Set<FakeChannel>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    FakeChannel.open.add(this);
  }
  postMessage(data: unknown) {
    for (const peer of FakeChannel.open)
      if (peer !== this && peer.name === this.name)
        queueMicrotask(() => peer.onmessage?.({ data: structuredClone(data) }));
  }
  close() {
    FakeChannel.open.delete(this);
  }
}

test("tabs share one live event connection elected through a lock", async () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  Object.assign(globalThis, { document: doc, BroadcastChannel: FakeChannel });
  Object.defineProperty(globalThis.navigator, "locks", {
    value: new FakeLocks(),
    configurable: true,
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const tab = () => {
      const seen: string[] = [];
      const stop = liveEvents({
        ready: () => seen.push("ready"),
        change: (topics) => seen.push(topics ? `change:${topics.join(",")}` : "change"),
        error: () => seen.push("error"),
      });
      return { seen, stop };
    };
    const first = tab();
    await settle();
    const second = tab();
    await settle();
    expect(FakeEventSource.all).toHaveLength(1);
    const [leader] = FakeEventSource.all;
    leader?.dispatchEvent(new Event("ready"));
    leader?.dispatchEvent(new Event("change"));
    await settle();
    expect(first.seen).toEqual(["ready", "change"]);
    expect(second.seen).toEqual(["ready", "change"]);

    const late = tab();
    await settle();
    expect(late.seen).toEqual(["ready"]);
    expect(first.seen).toEqual(["ready", "change"]);

    leader?.dispatchEvent(
      new MessageEvent("change", { data: JSON.stringify({ topics: ["tasks", "task:t1"] }) }),
    );
    leader?.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ all: true }) }));
    await settle();
    for (const each of [first, second, late])
      expect(each.seen.slice(-2)).toEqual(["change:tasks,task:t1", "change"]);

    first.stop();
    await settle();
    expect(leader?.closed).toBe(true);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]?.dispatchEvent(new Event("ready"));
    await settle();
    expect(second.seen.at(-1)).toBe("ready");
    expect(late.seen.at(-1)).toBe("ready");

    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(FakeEventSource.all[1]?.closed).toBe(true);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(second.seen).not.toContain("error");
    expect(late.seen).not.toContain("error");

    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(FakeEventSource.all).toHaveLength(3);
    expect(FakeEventSource.all.filter((source) => !source.closed)).toHaveLength(1);
    const resumed = FakeEventSource.all[2];
    resumed?.dispatchEvent(new Event("ready"));
    await settle();
    for (const tab of [second, late]) expect(tab.seen.slice(-2)).toEqual(["ready", "ready"]);
    resumed?.onerror?.();
    await settle();
    for (const tab of [second, late]) expect(tab.seen.at(-1)).toBe("error");
    resumed?.dispatchEvent(new Event("ready"));
    await settle();
    for (const tab of [second, late]) expect(tab.seen.slice(-2)).toEqual(["error", "ready"]);

    second.stop();
    late.stop();
    await settle();
    expect(FakeEventSource.all.every((source) => source.closed)).toBe(true);
    expect(FakeChannel.open.size).toBe(0);
  } finally {
    Object.assign(globalThis, { document: undefined, BroadcastChannel: saved.BroadcastChannel });
    Reflect.deleteProperty(globalThis.navigator, "locks");
  }
});
