import { useEffect, useRef, useState } from "react";
import type {
  TranscriptEntry,
  TranscriptEntryDetail,
  TranscriptEntryKind,
  TranscriptEntryPage,
  TranscriptFile,
  TranscriptSearchHit,
  TranscriptSearchPage,
} from "../shared/transcript-entries.ts";
import { call } from "./api.ts";
import { fullTime, relativeTime } from "./format.ts";
import { useLive } from "./live.ts";
import { Button, Chip, ErrorText } from "./ui.tsx";

export interface TranscriptAnchor {
  id: number;
  at: string | null;
}
const windowSize = 200,
  aroundSize = 100;
const presented: Record<TranscriptEntryKind, { role: string; kind: string; folded: boolean }> = {
  user_message: { role: "User", kind: "user", folded: false },
  agent_message: { role: "Agent", kind: "agent", folded: false },
  thinking: { role: "Thinking", kind: "event", folded: true },
  tool_call: { role: "Tool", kind: "tool", folded: false },
  tool_result: { role: "Tool result", kind: "tool", folded: true },
  system: { role: "System", kind: "event", folded: true },
  compaction: { role: "Compacted", kind: "event", folded: true },
  summary: { role: "Summary", kind: "event", folded: true },
  other: { role: "Record", kind: "event", folded: true },
};
const position = (entry: TranscriptAnchor, shift = 0) => `${entry.at ?? ""}|${entry.id + shift}`;
const size = (characters: number) =>
  characters < 1024 * 1024
    ? `${Math.ceil(characters / 1024)} KB`
    : `${(characters / 1048576).toFixed(1)} MB`;
function readable(entry: TranscriptEntry) {
  if (entry.kind !== "tool_call" || !entry.text || entry.text.length < entry.text_length)
    return entry.text;
  try {
    return JSON.stringify(JSON.parse(entry.text), null, 2);
  } catch {
    return entry.text;
  }
}

function Entry({
  entry,
  file,
  current,
}: {
  entry: TranscriptEntry;
  file: TranscriptFile | undefined;
  current: boolean;
}) {
  const [full, setFull] = useState<string | null>(null),
    [error, setError] = useState(""),
    shown = presented[entry.kind],
    text = full ?? readable(entry),
    clipped = full === null && entry.text_length > (entry.text?.length ?? 0),
    media = Array.isArray(entry.meta?.media) ? entry.meta.media.length : 0,
    body = (
      <>
        {text ? (
          <div className="message-content">{text}</div>
        ) : (
          <p className="transcript-empty">
            {media ? `${media} attachment${media > 1 ? "s" : ""}` : "No text"}
          </p>
        )}
        {clipped && (
          <Button
            variant="quiet"
            onClick={() =>
              void call<TranscriptEntryDetail>("transcripts_entry", { entry_id: entry.id })
                .then((detail) => setFull(detail.text ?? ""))
                .catch((e) => setError(e instanceof Error ? e.message : String(e)))
            }
          >
            Show all ({size(entry.text_length)})
          </Button>
        )}
        <ErrorText>{error}</ErrorText>
      </>
    );
  return (
    <article
      className="transcript-message"
      data-kind={shown.kind}
      data-entry={entry.id}
      data-current={current || undefined}
    >
      <header>
        <strong>
          {shown.role}
          {entry.tool_name ? ` · ${entry.tool_name}` : ""}
        </strong>
        {file?.path.includes("/subagents/") && <Chip tone="agent">Subagent</Chip>}
        {entry.is_error && <Chip tone="warning">Error</Chip>}
        {entry.at && (
          <time dateTime={entry.at} title={fullTime(entry.at)}>
            {new Date(entry.at).toLocaleTimeString(undefined, {
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
        )}
      </header>
      {shown.folded ? (
        <details open={current}>
          <summary>
            {(entry.text ?? "").trim().split("\n", 1)[0]?.slice(0, 120) || "Details"}
          </summary>
          {body}
        </details>
      ) : (
        body
      )}
    </article>
  );
}

export function SyncedTranscript({
  sessionId,
  anchor,
}: {
  sessionId: string;
  anchor: TranscriptAnchor | null;
}) {
  const [entries, setEntries] = useState<TranscriptEntry[]>([]),
    [files, setFiles] = useState<TranscriptFile[]>([]),
    [earlier, setEarlier] = useState<string | null>(null),
    [later, setLater] = useState<string | null>(null),
    [ready, setReady] = useState(false),
    [error, setError] = useState(""),
    state = useRef({ generation: 0, loading: false, stale: false, tail: null as string | null }),
    container = useRef<HTMLElement>(null),
    revision = useLive({ fast: [`transcript:${sessionId}`] });
  const page = (input: Record<string, unknown>) =>
    call<TranscriptEntryPage>("session_transcript_entries", {
      target_session_id: sessionId,
      ...input,
    });
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload the window when the session or the anchored entry changes.
  useEffect(() => {
    const generation = ++state.current.generation;
    state.current.tail = null;
    setReady(false);
    void (async () => {
      const before = await page({
          order: "desc",
          limit: anchor ? aroundSize : windowSize,
          ...(anchor ? { cursor: position(anchor, 1) } : {}),
        }),
        after = anchor
          ? await page({ order: "asc", limit: aroundSize, cursor: position(anchor) })
          : null;
      if (generation !== state.current.generation) return;
      const loaded = [...before.items.reverse(), ...(after?.items ?? [])],
        last = loaded.at(-1);
      state.current.tail = after?.next_cursor ? null : last ? position(last) : "";
      setEntries(loaded);
      setFiles(before.files);
      setEarlier(before.next_cursor);
      setLater(after?.next_cursor ?? null);
      setError("");
      setReady(true);
    })().catch(fail);
  }, [sessionId, anchor?.id]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Append entries decoded after the newest one shown.
  useEffect(() => {
    const current = state.current;
    if (!revision || current.tail === null) return;
    if (current.loading) {
      current.stale = true;
      return;
    }
    current.loading = true;
    const generation = current.generation;
    void (async () => {
      try {
        do {
          current.stale = false;
          const next = await page({
            order: "asc",
            limit: windowSize,
            ...(current.tail ? { cursor: current.tail } : {}),
          });
          if (generation !== current.generation || current.tail === null) return;
          const last = next.items.at(-1);
          if (last) current.tail = position(last);
          setFiles(next.files);
          setEntries((old) => [...old, ...next.items]);
          if (next.next_cursor) current.stale = true;
        } while (current.stale);
      } catch (e) {
        fail(e);
      } finally {
        current.loading = false;
      }
    })();
  }, [revision]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Scroll once the anchored window has rendered.
  useEffect(() => {
    if (ready && anchor)
      container.current
        ?.querySelector(`[data-entry="${anchor.id}"]`)
        ?.scrollIntoView({ block: "center" });
  }, [ready, anchor?.id]);
  const named = new Map(files.map((file) => [file.id, file]));
  return (
    <section className="transcript" aria-label="Synced session transcript" ref={container}>
      <ErrorText>{error}</ErrorText>
      {earlier && (
        <Button
          onClick={() =>
            void page({ order: "desc", limit: windowSize, cursor: earlier })
              .then((older) => {
                setEntries((old) => [...older.items.reverse(), ...old]);
                setEarlier(older.next_cursor);
              })
              .catch(fail)
          }
        >
          Load earlier
        </Button>
      )}
      {ready && !entries.length && (
        <p className="transcript-empty">The synced files hold no conversation yet.</p>
      )}
      {entries.map((entry) => (
        <Entry
          key={entry.id}
          entry={entry}
          file={named.get(entry.file_id)}
          current={entry.id === anchor?.id}
        />
      ))}
      {later && (
        <Button
          onClick={() =>
            void page({ order: "asc", limit: windowSize, cursor: later })
              .then((newer) => {
                const last = newer.items.at(-1);
                if (!newer.next_cursor) state.current.tail = last ? position(last) : later;
                setEntries((old) => [...old, ...newer.items]);
                setLater(newer.next_cursor);
              })
              .catch(fail)
          }
        >
          Load later
        </Button>
      )}
    </section>
  );
}

export function TranscriptSearch({
  query,
  filter,
  open,
}: {
  query: string;
  filter: Record<string, unknown>;
  open: (hit: TranscriptSearchHit) => void;
}) {
  const [hits, setHits] = useState<TranscriptSearchHit[]>([]),
    [more, setMore] = useState<number | null>(null),
    [error, setError] = useState(""),
    scope = JSON.stringify(filter);
  const search = (cursor: number) =>
    call<TranscriptSearchPage>("transcripts_search", {
      query,
      cursor,
      limit: 20,
      ...(JSON.parse(scope) as Record<string, unknown>),
    });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Search again when the words or the filters change.
  useEffect(() => {
    let active = true;
    setHits([]);
    setMore(null);
    if (query.trim().length < 2) return;
    const timer = setTimeout(
      () =>
        void search(0)
          .then((found) => {
            if (!active) return;
            setHits(found.items);
            setMore(found.next_cursor);
            setError("");
          })
          .catch((e) => active && setError(e instanceof Error ? e.message : String(e))),
      250,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, scope]);
  if (query.trim().length < 2 || (!hits.length && !error)) return null;
  return (
    <section className="transcript-hits" aria-label="Matches in transcripts">
      <h3>In transcripts</h3>
      <ErrorText>{error}</ErrorText>
      {hits.map((hit) => (
        <button type="button" className="split-row" key={hit.entry_id} onClick={() => open(hit)}>
          <span className="split-row-title">
            <strong>{hit.session_label ?? hit.session_id}</strong>
          </span>
          <span className="transcript-hit-snippet">{hit.snippet}</span>
          <small>
            <span>{presented[hit.kind].role}</span>
            {hit.tool_name && <span>{hit.tool_name}</span>}
            <span>{hit.harness}</span>
            {hit.at && (
              <time dateTime={hit.at} title={fullTime(hit.at)}>
                {relativeTime(hit.at)}
              </time>
            )}
          </small>
        </button>
      ))}
      {more !== null && (
        <Button
          variant="quiet"
          onClick={() =>
            void search(more)
              .then((found) => {
                setHits((old) => [...old, ...found.items]);
                setMore(found.next_cursor);
              })
              .catch((e) => setError(e instanceof Error ? e.message : String(e)))
          }
        >
          More matches
        </Button>
      )}
    </section>
  );
}
