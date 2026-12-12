import type { Database } from "bun:sqlite";
import {
  type DecodeJob,
  decodeTranscriptFile,
  forgetTranscriptFile,
  type HashJob,
  hashTranscriptFile,
  openTranscriptIndex,
} from "./transcript-decode.ts";

export type IndexRequest = { id: number; index: string } & (
  | { decode: DecodeJob }
  | { forget: string[] }
  | { hash: HashJob }
);
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage: (message: unknown) => void;
};
let db: Database | undefined;
scope.onmessage = (event: MessageEvent) => {
  const request = event.data as IndexRequest;
  try {
    db ??= openTranscriptIndex(request.index);
    if ("hash" in request)
      scope.postMessage({ id: request.id, hashed: hashTranscriptFile(request.hash) });
    else if ("forget" in request) {
      for (const id of request.forget) forgetTranscriptFile(db, id);
      scope.postMessage({ id: request.id });
    } else
      scope.postMessage({
        id: request.id,
        result: decodeTranscriptFile(db, request.decode, new Date().toISOString()),
      });
  } catch (error) {
    scope.postMessage({
      id: request.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
