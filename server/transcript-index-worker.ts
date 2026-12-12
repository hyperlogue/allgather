import type { Database } from "bun:sqlite";
import {
  type DecodeJob,
  decodeTranscriptFile,
  forgetTranscriptFile,
  openTranscriptIndex,
} from "./transcript-decode.ts";

export type IndexRequest = { id: number; index: string } & (
  | { decode: DecodeJob }
  | { forget: string[] }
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
    if ("forget" in request) {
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
