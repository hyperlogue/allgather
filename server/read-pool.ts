import { AppError, type Operation, operations, type Principal } from "../shared/contracts.ts";
import type { Config } from "./config.ts";

export type ReadSettings = Pick<Config, "dataDir" | "managedSessions" | "trashTtlDays">;
export interface ReadRequest {
  name: Operation;
  input: unknown;
  principal: Principal;
}
export type ReadResponse =
  | { result: unknown }
  | { error: { code: string; message: string; status: number; details?: unknown } };

export function independentRead(name: Operation) {
  return (
    !operations[name].write &&
    !/^(docs?_|requests_)/.test(name) &&
    name !== "session_requests" &&
    name !== "links_context"
  );
}

interface Job {
  request: ReadRequest;
  signal?: AbortSignal;
  resolve(value: unknown): void;
  reject(error: Error): void;
}
interface Reader {
  worker: Worker;
  job?: Job;
}
const unavailable = () => new AppError("unavailable", "Database reader unavailable", 503);

export class ReadPool {
  private readers = new Set<Reader>();
  private queue: Job[] = [];
  private closed = false;
  constructor(private settings: ReadSettings) {}
  run(request: ReadRequest, signal?: AbortSignal): Promise<unknown> {
    if (this.closed || this.queue.length >= 64) return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
      this.queue.push({ request, signal, resolve, reject });
      this.pump();
    });
  }
  private pump() {
    while (this.queue.length) {
      const job = this.queue[0];
      if (job.signal?.aborted) {
        this.queue.shift();
        job.reject(new AppError("cancelled", "Request cancelled", 499));
        continue;
      }
      try {
        let reader = [...this.readers].find((r) => !r.job);
        if (!reader) {
          if (this.readers.size >= 2) return;
          reader = this.start();
        }
        reader.worker.postMessage(job.request);
        reader.job = job;
      } catch {
        job.reject(unavailable());
      }
      this.queue.shift();
    }
  }
  private start() {
    const worker = new Worker(
      import.meta.path.includes("$bunfs") || import.meta.path.includes("~BUN")
        ? "./read-worker.ts"
        : new URL("./read-worker.ts", import.meta.url),
    );
    const reader: Reader = { worker };
    const failed = () => {
      if (!this.readers.delete(reader)) return;
      reader.job?.reject(unavailable());
      worker.terminate();
      this.pump();
    };
    worker.addEventListener("close", failed);
    worker.onerror = failed;
    worker.onmessageerror = failed;
    worker.onmessage = ({ data }: MessageEvent<ReadResponse>) => {
      const job = reader.job;
      if (!job) return;
      reader.job = undefined;
      if ("error" in data) {
        const { code, message, status, details } = data.error;
        job.reject(new AppError(code, message, status, details));
      } else job.resolve(data.result);
      this.pump();
    };
    this.readers.add(reader);
    worker.postMessage(this.settings);
    return reader;
  }
  close() {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(unavailable());
    for (const reader of this.readers) {
      reader.job?.reject(unavailable());
      reader.worker.terminate();
    }
    this.readers.clear();
  }
}
