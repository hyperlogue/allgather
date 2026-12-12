export const transcriptEntryKinds = [
  "user_message",
  "agent_message",
  "thinking",
  "tool_call",
  "tool_result",
  "system",
  "compaction",
  "summary",
  "other",
] as const;
export type TranscriptEntryKind = (typeof transcriptEntryKinds)[number];
export const TRANSCRIPT_ENTRY_TEXT_MAX = 1024 * 1024;
export const TRANSCRIPT_ENTRY_RAW_MAX = 4 * 1024 * 1024;
export interface TranscriptEntry {
  id: number;
  file_id: string;
  at: string | null;
  kind: TranscriptEntryKind;
  turn: string | null;
  tool_name: string | null;
  tool_call_id: string | null;
  is_error: boolean | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  text: string | null;
  text_length: number;
  meta: Record<string, unknown> | null;
}
export interface TranscriptFile {
  id: string;
  session_id: string;
  machine_id: string;
  harness: string;
  path: string;
  length: number;
  decoded_through: number;
  received_at: string;
}
export interface TranscriptEntryPage {
  items: TranscriptEntry[];
  files: TranscriptFile[];
  next_cursor: string | null;
}
export interface TranscriptEntryDetail extends TranscriptEntry {
  session_id: string;
  file: TranscriptFile;
  raw?: string;
  raw_length: number;
}
export interface TranscriptSearchHit {
  entry_id: number;
  session_id: string;
  session_label: string | null;
  project_ids: string[];
  machine_id: string;
  harness: string;
  path: string;
  at: string | null;
  kind: TranscriptEntryKind;
  tool_name: string | null;
  is_error: boolean | null;
  snippet: string;
}
export interface TranscriptSearchPage {
  items: TranscriptSearchHit[];
  next_cursor: number | null;
}
