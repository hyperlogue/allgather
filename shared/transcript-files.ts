export const TRANSCRIPT_SYNC_CAPABILITY = "transcript-sync.v1";
export const TRANSCRIPT_CHUNK_MAX_BYTES = 8 * 1024 * 1024;
export const TRANSCRIPT_CHUNK_DECODED_MAX_BYTES = 16 * 1024 * 1024;
export const TRANSCRIPT_STATE_MAX_BYTES = 1024 * 1024;
export const TRANSCRIPT_HEAD_BYTES = 4096;
export const TRANSCRIPT_STATUS_MAX_SESSIONS = 200;
export const TRANSCRIPT_PATH_MAX_BYTES = 1024;

export type TranscriptFileKind = "log" | "state";
export interface TranscriptFileIdentity {
  session: string;
  kind: TranscriptFileKind;
}

const sessionId = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const segment = "(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]{1,200}";
const below = `(?:/${segment}){1,6}`;

const sessionFiles: Record<string, RegExp> = {
  "claude-code": new RegExp(`^projects/${segment}/(${sessionId})(?:\\.jsonl|${below})$`),
  codex: new RegExp(`^sessions/\\d{4}/\\d{2}/\\d{2}/rollout-[0-9T-]{19}-(${sessionId})\\.jsonl$`),
  antigravity: new RegExp(`^brain/(${sessionId})/\\.system_generated${below}$`),
};
const duplicates: Record<string, RegExp> = {
  antigravity: /\/\.system_generated\/logs\/chunks\//,
};

export const transcriptHarnesses = Object.keys(sessionFiles);
export const nativeSessionIdPattern = new RegExp(`^${sessionId}$`);

export function transcriptFile(harness: string, path: string): TranscriptFileIdentity | null {
  if (path.length > TRANSCRIPT_PATH_MAX_BYTES) return null;
  const match = sessionFiles[harness]?.exec(path);
  if (!match || duplicates[harness]?.test(path)) return null;
  return { session: match[1]!, kind: path.endsWith(".json") ? "state" : "log" };
}
