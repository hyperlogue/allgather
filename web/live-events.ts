import { type LiveTopic, liveChangeTopics } from "../shared/live-topics.ts";

type ChangedTopics = readonly LiveTopic[] | null;
export interface LiveEventHandlers {
  change: (topics: ChangedTopics) => void;
  ready?: () => void;
  error?: () => void;
}

type LiveEvent = "ready" | "change" | "error";
type SharedMessage =
  | { type: "hello"; sender: string }
  | { type: "event"; event: LiveEvent; target?: string; topics?: ChangedTopics };

const deliver = (handlers: LiveEventHandlers, event: LiveEvent, topics: ChangedTopics = null) =>
  event === "change" ? handlers.change(topics) : handlers[event]?.();

function directEvents(
  url: string,
  emit: (event: LiveEvent, topics?: ChangedTopics) => void,
): () => void {
  const source = new EventSource(url);
  source.addEventListener("ready", () => emit("ready"));
  source.addEventListener("change", (event) =>
    emit("change", liveChangeTopics((event as MessageEvent).data)),
  );
  source.onerror = () => emit("error");
  return () => source.close();
}

function sharedEvents(url: string, handlers: LiveEventHandlers): () => void {
  const name = `allgather-live-events-v1:${url}`;
  const channel = new BroadcastChannel(name);
  const id = crypto.randomUUID();
  let election: AbortController | undefined;
  let fallback: (() => void) | undefined;
  let connected = false;
  let stopped = false;
  const broadcast = (event: LiveEvent, topics: ChangedTopics = null) => {
    connected = event !== "error";
    channel.postMessage({ type: "event", event, topics } satisfies SharedMessage);
    deliver(handlers, event, topics);
  };
  const visible = () => document.visibilityState !== "hidden";
  const elect = () => {
    if (stopped || election || fallback || !visible()) return;
    const candidate = new AbortController();
    election = candidate;
    void navigator.locks
      .request(name, { signal: candidate.signal }, async () => {
        const close = directEvents(url, broadcast);
        await new Promise<void>((resolve) => {
          if (candidate.signal.aborted) resolve();
          else candidate.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        close();
        if (connected && !stopped) broadcast("error");
      })
      .catch(() => {
        if (!candidate.signal.aborted && !stopped)
          fallback ??= directEvents(url, (event, topics) => deliver(handlers, event, topics));
      })
      .finally(() => {
        if (election === candidate) election = undefined;
        if (candidate.signal.aborted) elect();
      });
  };
  const hello = () => channel.postMessage({ type: "hello", sender: id } satisfies SharedMessage);
  const visibility = () => {
    if (!visible()) {
      election?.abort();
      return;
    }
    hello();
    elect();
  };
  channel.onmessage = ({ data }: MessageEvent<SharedMessage>) => {
    if (data?.type === "event" && (!data.target || data.target === id))
      deliver(handlers, data.event, data.topics ?? null);
    else if (data?.type === "hello" && election && connected)
      channel.postMessage({
        type: "event",
        event: "ready",
        target: data.sender,
      } satisfies SharedMessage);
  };
  document.addEventListener("visibilitychange", visibility);
  if (visible()) visibility();
  else hello();
  return () => {
    stopped = true;
    document.removeEventListener("visibilitychange", visibility);
    election?.abort();
    fallback?.();
    channel.close();
  };
}

export function liveEvents(handlers: LiveEventHandlers, url = "/api/events"): () => void {
  const shared = typeof BroadcastChannel !== "undefined" && !!globalThis.navigator?.locks;
  let close: (() => void) | undefined;
  const open = () => {
    close ??= shared
      ? sharedEvents(url, handlers)
      : directEvents(url, (event, topics) => deliver(handlers, event, topics));
  };
  const hide = () => {
    close?.();
    close = undefined;
  };
  const restore = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) open();
  };
  addEventListener("pagehide", hide);
  addEventListener("pageshow", restore);
  open();
  return () => {
    removeEventListener("pagehide", hide);
    removeEventListener("pageshow", restore);
    hide();
  };
}
