import { createHash } from "node:crypto";

export function messageRequestDigest(name: string, input: Record<string, unknown>) {
  const fields =
    name === "sessions_send"
      ? [name, input.operation_key, input.target_session_id, input.body]
      : [name, input.cursor ?? 0, input.limit ?? 50];
  if (name === "sessions_inbox" && input.target_session_id !== undefined)
    fields.push(input.target_session_id);
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
