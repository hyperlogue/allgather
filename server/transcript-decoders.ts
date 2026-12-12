import type { TranscriptEntryKind } from "../shared/transcript-entries.ts";

type Json = Record<string, unknown>;
export type DecodeContext = Record<string, unknown>;
export interface DecodedEntry {
  kind: TranscriptEntryKind;
  at?: string | null;
  native_id?: string | null;
  turn?: string | null;
  tool_name?: string | null;
  tool_call_id?: string | null;
  is_error?: boolean | null;
  model?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  text?: string | null;
  meta?: Json;
}
interface LineDecoder {
  form: "lines";
  name: string;
  version: number;
  opaque?: (head: string) => string | null;
  decode: (record: Json, context: DecodeContext) => DecodedEntry[];
}
interface TextDecoder {
  form: "text";
  name: string;
  version: number;
}
export type TranscriptDecoder = LineDecoder | TextDecoder;

const rememberedCalls = 256;
const object = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
const sum = (...values: unknown[]) => {
  const known = values.map(count).filter((value) => value !== null);
  return known.length ? known.reduce((total, value) => total + value, 0) : null;
};
const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
function instant(value: unknown) {
  const time =
    typeof value === "number"
      ? value < 1e11
        ? value * 1000
        : value
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function details(values: Json) {
  const kept = Object.entries(values).filter(
    ([, value]) =>
      value !== undefined &&
      value !== null &&
      value !== false &&
      value !== "" &&
      !(Array.isArray(value) && !value.length),
  );
  return kept.length ? Object.fromEntries(kept) : undefined;
}
const encodedBytes = (value: unknown) =>
  typeof value === "string" ? Math.floor((value.length * 3) / 4) : null;
function prompt(context: DecodeContext, value: string | null) {
  if (context.prompt || !value || value.startsWith("<")) return;
  const line = value.trim().split("\n", 1)[0]?.trim();
  if (line) context.prompt = line.slice(0, 160);
}
function rememberCall(context: DecodeContext, id: string | null, name: string | null) {
  if (!id || !name) return;
  const calls = object(context.calls);
  calls[id] = name;
  const ids = Object.keys(calls);
  for (const stale of ids.slice(0, Math.max(0, ids.length - rememberedCalls))) delete calls[stale];
  context.calls = calls;
}
const calledTool = (context: DecodeContext, id: string | null) =>
  id ? text(object(context.calls)[id]) : null;

function blocks(content: unknown) {
  if (typeof content === "string") return { text: content || null, media: [] as Json[] };
  const parts: string[] = [],
    media: Json[] = [];
  for (const item of list(content)) {
    const block = object(item),
      source = object(block.source);
    if (typeof block.text === "string") parts.push(block.text);
    else if (block.type === "image" || block.type === "document")
      media.push({
        type: block.type,
        media_type: source.media_type,
        bytes: encodedBytes(source.data),
      });
    else if (typeof block.image_url === "string")
      media.push({
        type: "image",
        media_type: /^data:([^;,]+)/.exec(block.image_url)?.[1],
        bytes: encodedBytes(block.image_url),
      });
    else if (block.type) media.push({ type: block.type });
  }
  return { text: parts.join("\n\n") || null, media };
}

const claudeCode: LineDecoder = {
  form: "lines",
  name: "claude-jsonl",
  version: 1,
  opaque: (head) => /^\{"type":"(api-request-(?:blob|shape))"/.exec(head)?.[1] ?? null,
  decode(record, context) {
    const type = text(record.type) ?? "unknown",
      message = object(record.message),
      base = {
        at: instant(record.timestamp),
        native_id: text(record.uuid),
        turn: text(record.promptId) ?? text(record.turnPromptId),
      },
      shared = {
        sidechain: record.isSidechain === true,
        agent_id: text(record.agentId),
      };
    if (!context.cwd && text(record.cwd)) context.cwd = record.cwd;
    if (type === "user") {
      const kind: TranscriptEntryKind = record.isCompactSummary
        ? "summary"
        : record.isMeta
          ? "system"
          : "user_message";
      const result = object(record.toolUseResult),
        entries: DecodedEntry[] = [],
        said: unknown[] = [];
      for (const item of typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : list(message.content)) {
        const block = object(item);
        if (block.type !== "tool_result") {
          said.push(block);
          continue;
        }
        const id = text(block.tool_use_id),
          output = blocks(block.content);
        entries.push({
          ...base,
          kind: "tool_result",
          tool_call_id: id,
          tool_name: calledTool(context, id),
          is_error: block.is_error === true,
          text: output.text,
          meta: details({
            ...shared,
            media: output.media,
            output_file: text(result.persistedOutputPath)?.split("/").pop(),
            output_bytes: count(result.persistedOutputSize),
            interrupted: result.interrupted === true,
          }),
        });
      }
      if (said.length) {
        const spoken = blocks(said);
        if (kind === "user_message" && !shared.sidechain) prompt(context, spoken.text);
        entries.unshift({
          ...base,
          kind,
          text: spoken.text,
          meta: details({ ...shared, media: spoken.media, origin: object(record.origin).kind }),
        });
      }
      return entries.length ? entries : [{ ...base, kind: "other", meta: { type } }];
    }
    if (type === "assistant") {
      const usage = object(message.usage),
        cached = count(usage.cache_read_input_tokens),
        written = count(usage.cache_creation_input_tokens),
        entries: DecodedEntry[] = [];
      for (const item of list(message.content)) {
        const block = object(item),
          meta = { ...shared, message_id: text(message.id) };
        if (block.type === "thinking" || block.type === "redacted_thinking")
          entries.push({
            ...base,
            kind: "thinking",
            text: text(block.thinking),
            meta: details({ ...meta, redacted: block.type === "redacted_thinking" }),
          });
        else if (block.type === "text")
          entries.push({
            ...base,
            kind: "agent_message",
            text: text(block.text),
            meta: details(meta),
          });
        else if (block.type === "tool_use" || block.type === "server_tool_use") {
          const id = text(block.id),
            name = text(block.name);
          rememberCall(context, id, name);
          entries.push({
            ...base,
            kind: "tool_call",
            tool_call_id: id,
            tool_name: name,
            text: json(block.input),
            meta: details(meta),
          });
        } else if (text(block.tool_use_id)) {
          const id = text(block.tool_use_id);
          entries.push({
            ...base,
            kind: "tool_result",
            tool_call_id: id,
            tool_name: calledTool(context, id),
            text: json(block.content),
            meta: details({ ...meta, block: block.type }),
          });
        } else
          entries.push({ ...base, kind: "other", meta: details({ ...meta, block: block.type }) });
      }
      const first = entries[0] ?? { ...base, kind: "other" as const, meta: { type } };
      first.model = text(message.model);
      first.input_tokens = sum(usage.input_tokens, cached, written);
      first.output_tokens = count(usage.output_tokens);
      first.meta = details({
        ...first.meta,
        cached_input_tokens: cached,
        cache_write_input_tokens: written,
        stop_reason: text(message.stop_reason),
      });
      return entries.length ? entries : [first];
    }
    if (type === "system") {
      const compact = object(record.compactMetadata);
      return [
        {
          ...base,
          kind: record.subtype === "compact_boundary" ? "compaction" : "system",
          text: text(record.content),
          meta: details({
            ...shared,
            subtype: text(record.subtype),
            level: text(record.level),
            trigger: text(compact.trigger),
            tokens_before: count(compact.preTokens),
            duration_ms: count(record.durationMs),
          }),
        },
      ];
    }
    if (type === "summary") return [{ ...base, kind: "summary", text: text(record.summary) }];
    if (type === "attachment") {
      const rendered = list(record.rendered)
        .map((item) => text(object(item).content))
        .filter(Boolean);
      return [
        {
          ...base,
          kind: "system",
          text: rendered.join("\n\n") || null,
          meta: details({ ...shared, attachment: text(object(record.attachment).type) }),
        },
      ];
    }
    const title = text(record.aiTitle) ?? text(record.customTitle);
    if (title) context.title = title.slice(0, 160);
    return [
      {
        ...base,
        kind: "other",
        meta: details({ type, title, operation: text(record.operation) }),
      },
    ];
  },
};

const codexItems: Record<string, (item: Json) => Partial<DecodedEntry>> = {
  CommandExecution: (item) => ({
    is_error: count(item.exit_code) === null ? null : item.exit_code !== 0,
    meta: {
      command: text(list(item.command).at(-1))?.slice(0, 2000),
      cwd: text(item.cwd),
      exit_code: count(item.exit_code),
      status: text(item.status),
    },
  }),
  McpToolCall: (item) => ({
    tool_name: text(item.tool),
    is_error: item.status === "failed",
    meta: { server: text(item.server), status: text(item.status) },
  }),
  FileChange: (item) => ({
    is_error: item.status === "failed",
    meta: { files: Object.keys(object(item.changes)).slice(0, 50), status: text(item.status) },
  }),
  SubAgentActivity: (item) => ({
    meta: {
      activity: text(item.kind),
      agent_session: text(item.agent_thread_id),
      agent_path: text(item.agent_path),
    },
  }),
  CollabAgentToolCall: (item) => ({
    tool_name: text(item.tool),
    meta: { status: text(item.status), receivers: list(item.receiver_thread_ids) },
  }),
};
const codex: LineDecoder = {
  form: "lines",
  name: "codex-rollout",
  version: 1,
  decode(record, context) {
    const type = text(record.type) ?? "unknown",
      payload = object(record.payload),
      kind = text(payload.type),
      passthrough = object(payload.internal_chat_message_metadata_passthrough),
      base = {
        at: instant(record.timestamp),
        native_id: text(payload.id),
        turn: text(payload.turn_id) ?? text(passthrough.turn_id),
      },
      other = (meta: Json, more: Partial<DecodedEntry> = {}): DecodedEntry[] => [
        {
          ...base,
          kind: "other",
          ...more,
          meta: details({ type, event: kind, ...meta, ...more.meta }),
        },
      ];
    if (type === "session_meta") {
      if (text(payload.cwd)) context.cwd = payload.cwd;
      return [
        {
          ...base,
          kind: "system",
          meta: details({
            type,
            cwd: text(payload.cwd),
            version: text(payload.cli_version),
            originator: text(payload.originator),
            source: typeof payload.source === "string" ? payload.source : json(payload.source),
            thread_source: text(payload.thread_source),
          }),
        },
      ];
    }
    if (type === "turn_context") {
      if (text(payload.model)) context.model = payload.model;
      return other(
        { cwd: text(payload.cwd), approval_policy: text(payload.approval_policy) },
        { model: text(payload.model) },
      );
    }
    if (type === "compacted")
      return [
        {
          ...base,
          kind: "compaction",
          text: text(payload.message),
          meta: details({ window: count(payload.window_number) }),
        },
      ];
    if (type === "token_usage_record") {
      const usage = object(payload.usage);
      return other(
        {
          cached_input_tokens: count(usage.cached_input_tokens),
          reasoning_output_tokens: count(usage.reasoning_output_tokens),
        },
        {
          model: text(context.model),
          input_tokens: count(usage.input_tokens),
          output_tokens: count(usage.output_tokens),
        },
      );
    }
    if (type === "event_msg") {
      if (kind === "turn_aborted")
        return [
          {
            ...base,
            kind: "system",
            text: `Turn ${text(payload.reason) ?? "aborted"}`,
            meta: { type, event: kind },
          },
        ];
      if (kind !== "item_completed") return other({});
      const item = object(payload.item),
        name = text(item.type) ?? "unknown";
      return other(
        { item: name, extension: text(item.kind) },
        { native_id: text(item.id), ...codexItems[name]?.(item) },
      );
    }
    if (type !== "response_item") return other({});
    const model = text(context.model);
    if (kind === "message" || kind === "agent_message") {
      const content = blocks(payload.content),
        source = text(list(passthrough.content_item_kinds)[0]),
        role = text(payload.role),
        spoken = role === "user" && (source?.startsWith("user.") ?? true),
        entry: TranscriptEntryKind =
          kind === "agent_message" || role === "assistant"
            ? "agent_message"
            : spoken
              ? "user_message"
              : "system";
      if (spoken) prompt(context, content.text);
      return [
        {
          ...base,
          kind: entry,
          model: entry === "agent_message" ? model : null,
          text: content.text,
          meta: details({
            media: content.media,
            context: entry === "system" ? source : null,
            role: entry === "system" ? role : null,
            author: text(payload.author),
            recipient: text(payload.recipient),
            phase: text(payload.phase),
          }),
        },
      ];
    }
    if (kind === "reasoning")
      return [
        {
          ...base,
          kind: "thinking",
          model,
          text: blocks(payload.summary).text,
          meta: details({ encrypted: typeof payload.encrypted_content === "string" }),
        },
      ];
    const call = text(payload.call_id);
    if (kind?.endsWith("_output")) {
      const output = blocks(payload.output);
      return [
        {
          ...base,
          kind: "tool_result",
          tool_call_id: call,
          tool_name: calledTool(context, call),
          text: output.text,
          meta: details({ media: output.media }),
        },
      ];
    }
    if (kind?.endsWith("_call")) {
      const name = text(payload.name) ?? kind.slice(0, -5);
      rememberCall(context, call, name);
      return [
        {
          ...base,
          kind: "tool_call",
          model,
          tool_call_id: call,
          tool_name: name,
          text:
            text(payload.arguments) ??
            text(payload.input) ??
            json(payload.action ?? payload.query ?? null),
          meta: details({ status: text(payload.status) }),
        },
      ];
    }
    return other({});
  },
};

const antigravity: LineDecoder = {
  form: "lines",
  name: "antigravity-jsonl",
  version: 1,
  decode(record, context) {
    const type = text(record.type) ?? "unknown",
      step = count(record.step_index),
      base = { at: instant(record.created_at), native_id: step === null ? null : `step-${step}` },
      meta = { step, status: record.status === "DONE" ? null : text(record.status) },
      content = text(record.content);
    if (type === "USER_INPUT") {
      prompt(context, content);
      return [{ ...base, kind: "user_message", text: content, meta: details(meta) }];
    }
    if (type === "PLANNER_RESPONSE") {
      const entries: DecodedEntry[] = [],
        cached = count(record.cache_read_tokens),
        pending: Json[] = [];
      if (text(record.thinking))
        entries.push({
          ...base,
          kind: "thinking",
          text: text(record.thinking),
          meta: details(meta),
        });
      if (content)
        entries.push({ ...base, kind: "agent_message", text: content, meta: details(meta) });
      list(record.tool_calls).forEach((item, index) => {
        const call = object(item),
          id = `step-${step}-call-${index}`,
          name = text(call.name);
        pending.push({ id, name });
        entries.push({
          ...base,
          kind: "tool_call",
          tool_call_id: id,
          tool_name: name,
          text: json(call.args),
          meta: details(meta),
        });
      });
      if (pending.length) context.pending = pending;
      const first = entries[0] ?? {
        ...base,
        kind: "other" as const,
        meta: details({ ...meta, type }),
      };
      first.model = text(record.model);
      first.input_tokens = sum(record.input_tokens, cached);
      first.output_tokens = count(record.output_tokens);
      first.meta = details({ ...first.meta, cached_input_tokens: cached });
      return entries.length ? entries : [first];
    }
    if (type === "GENERIC") {
      const pending = list(context.pending),
        call = object(pending.shift());
      context.pending = pending;
      return [
        {
          ...base,
          kind: "tool_result",
          tool_call_id: text(call.id),
          tool_name: text(call.name),
          is_error: record.status === "ERROR" ? true : null,
          text: content,
          meta: details(meta),
        },
      ];
    }
    return [
      {
        ...base,
        kind: type === "CHECKPOINT" ? "compaction" : type === "SYSTEM_MESSAGE" ? "system" : "other",
        text: content,
        input_tokens: count(record.input_tokens),
        output_tokens: count(record.output_tokens),
        meta: details({ ...meta, type: type === "SYSTEM_MESSAGE" ? null : type }),
      },
    ];
  },
};

const sideText: TextDecoder = { form: "text", name: "text", version: 1 };
const decoders: Record<string, [RegExp, TranscriptDecoder][]> = {
  "claude-code": [
    [/\/tool-results\/[^/]+\.(?:txt|log|md)$/, sideText],
    [/^projects\/[^/]+\/[^/]+(?:\/subagents\/(?:[^/]+\/)*agent-[^/]+)?\.jsonl$/, claudeCode],
  ],
  codex: [[/\.jsonl$/, codex]],
  antigravity: [
    [/\/logs\/transcript_full\.jsonl$/, antigravity],
    [/\/tasks\/[^/]+\.log$/, sideText],
  ],
};
export function transcriptDecoder(harness: string, path: string) {
  return decoders[harness]?.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}
