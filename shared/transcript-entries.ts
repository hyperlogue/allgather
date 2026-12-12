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
