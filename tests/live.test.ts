import { expect, test } from "bun:test";
import { type LiveClock, LiveUpdates } from "../web/live.ts";

function fixture() {
  let now = 0,
    visible = true,
    next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: LiveClock = {
    now: () => now,
    setTimeout(run, ms) {
      timers.set(++next, { at: now + ms, run });
      return next;
    },
    clearTimeout: (timer) => void timers.delete(timer as number),
    visible: () => visible,
  };
  const live = new LiveUpdates(clock);
  return {
    live,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = end;
    },
    show(value: boolean) {
      visible = value;
      if (value) live.shown();
    },
    counter(interest: Parameters<LiveUpdates["subscribe"]>[0]) {
      const runs: number[] = [];
      const stop = live.subscribe(interest, () => runs.push(now));
      return { runs, stop };
    },
  };
}

test("a subscription runs only for its topics and at most once per interval", () => {
  const f = fixture(),
    tasks = f.counter({ normal: ["tasks"] }),
    approvals = f.counter({ fast: ["approvals"] });
  f.live.publish(["sessions", "session:s1"]);
  expect([tasks.runs, approvals.runs]).toEqual([[], []]);

  f.live.publish(["tasks", "task:t1"]);
  f.live.publish(["approvals"]);
  expect([tasks.runs, approvals.runs]).toEqual([[0], [0]]);

  for (let i = 0; i < 30; i++) {
    f.advance(500);
    f.live.publish(["tasks", "approvals"]);
  }
  expect(tasks.runs).toEqual([0, 10000]);
  expect(approvals.runs).toEqual([0, 2000, 4000, 6000, 8000, 10000, 12000, 14000]);
  f.advance(60000);
  expect(tasks.runs).toEqual([0, 10000, 20000]);
  expect(approvals.runs.at(-1)).toBe(16000);
});

test("an entity topic refreshes a detail sooner than its domain does", () => {
  const f = fixture(),
    detail = f.counter({ fast: ["task:t1"], normal: ["tasks"] });
  f.live.publish(["tasks", "task:t2"]);
  f.advance(1000);
  f.live.publish(["tasks", "task:t2"]);
  f.advance(1000);
  expect(detail.runs).toEqual([0]);
  f.live.publish(["tasks", "task:t1"]);
  expect(detail.runs).toEqual([0, 2000]);
  f.live.publish(["tasks", "task:t2"]);
  f.advance(9999);
  expect(detail.runs).toEqual([0, 2000]);
  f.advance(1);
  expect(detail.runs).toEqual([0, 2000, 12000]);
});

test("a hidden tab waits and catches up once when shown", () => {
  const f = fixture(),
    tasks = f.counter({ normal: ["tasks"] }),
    docs = f.counter({ normal: ["docs"] });
  f.show(false);
  f.live.publish(["tasks"]);
  f.advance(60000);
  f.live.publish(["tasks"]);
  expect(tasks.runs).toEqual([]);

  f.show(true);
  f.advance(300);
  expect([tasks.runs, docs.runs]).toEqual([[60300], []]);

  f.show(false);
  f.live.publish(["tasks"]);
  f.advance(60000);
  f.show(true);
  f.live.publish(null);
  f.advance(60000);
  expect([tasks.runs, docs.runs]).toEqual([[60300, 120300], [120300]]);
});

test("a reconnect reloads what was not just loaded and does not delay the next change", () => {
  const f = fixture(),
    tasks = f.counter({ normal: ["tasks"] }),
    approvals = f.counter({ fast: ["approvals"] });
  f.advance(500);
  f.live.publish(null);
  f.advance(1499);
  expect([tasks.runs, approvals.runs]).toEqual([[], []]);
  f.advance(1);
  expect([tasks.runs, approvals.runs]).toEqual([[], [2000]]);
  f.live.publish(["approvals"]);
  f.advance(8000);
  expect([tasks.runs, approvals.runs]).toEqual([[10000], [2000, 2000]]);
});

test("a local change runs everything at once without delaying the next server change", () => {
  const f = fixture(),
    tasks = f.counter({ normal: ["tasks"] }),
    docs = f.counter({ fast: ["doc:d1"] });
  f.advance(1000);
  f.live.invalidate();
  expect([tasks.runs, docs.runs]).toEqual([[1000], [1000]]);
  f.advance(300);
  f.live.publish(["tasks"]);
  expect([tasks.runs, docs.runs]).toEqual([[1000, 1300], [1000]]);
  f.advance(300);
  f.live.publish(["tasks"]);
  f.advance(9699);
  expect(tasks.runs).toEqual([1000, 1300]);
  f.advance(1);
  expect(tasks.runs).toEqual([1000, 1300, 11300]);

  tasks.stop();
  f.live.invalidate();
  expect(tasks.runs).toEqual([1000, 1300, 11300]);
});

test("a rate limit defers every subscription until the retry time", () => {
  const f = fixture(),
    tasks = f.counter({ normal: ["tasks"] }),
    docs = f.counter({ fast: ["doc:d1"] });
  f.live.pause(30000);
  f.live.publish(["tasks"]);
  f.live.invalidate();
  f.advance(29999);
  expect([tasks.runs, docs.runs]).toEqual([[], []]);
  f.advance(1);
  expect([tasks.runs, docs.runs]).toEqual([[30000], [30000]]);
});

test("a slow subscription shows the first change at once and then at most twice a minute", () => {
  const f = fixture(),
    recent = f.counter({ slow: ["sessions"] }),
    open = f.counter({ fast: ["session:s1"], normal: ["sessions"] });
  for (let i = 0; i < 70; i++) {
    f.live.publish(["sessions"]);
    f.advance(1000);
  }
  expect(recent.runs).toEqual([0, 30000, 60000]);
  expect(open.runs).toEqual([0, 10000, 20000, 30000, 40000, 50000, 60000, 70000]);
  f.advance(60000);
  expect(recent.runs).toEqual([0, 30000, 60000, 90000]);
  f.live.publish(["sessions"]);
  f.live.publish(null);
  f.advance(29999);
  expect(recent.runs).toEqual([0, 30000, 60000, 90000, 130000]);
  f.advance(1);
  expect(recent.runs).toEqual([0, 30000, 60000, 90000, 130000, 160000]);
});
