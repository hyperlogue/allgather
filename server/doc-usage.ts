import type { Database } from "bun:sqlite";
import {
  type ActivityMetric,
  activityDate,
  DEFAULT_TRASH_TTL_DAYS,
  type DocGcResult,
  type DocUsage,
  type GcCandidate,
  MAX_TRASH_TTL_DAYS,
  type UsageWindow,
  usagePeriods,
} from "../shared/doc-usage.ts";
import { DocError, requireObject } from "../shared/doc-validation.ts";
import { nowIso } from "./doc-clock.ts";
import type { DocStore } from "./doc-store.ts";

export function trashTtlDays(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TRASH_TTL_DAYS
  )
    throw new DocError(`ttlDays must be an integer from 1 to ${MAX_TRASH_TTL_DAYS}`);
  return value;
}
// Published content and image references share one hash namespace. Patch text
// lives in SQL and counts once per committed version, independently of blobs.
const REFERENCES = `SELECT f.doc_id, f.blob_hash AS hash FROM doc_version_files f
  JOIN doc_versions v ON v.doc_id=f.doc_id AND v.seq=f.version_seq WHERE v.published_at IS NOT NULL
  UNION SELECT f.doc_id, f.rendered_blob_hash FROM doc_version_files f
  JOIN doc_versions v ON v.doc_id=f.doc_id AND v.seq=f.version_seq WHERE v.published_at IS NOT NULL AND f.rendered_blob_hash IS NOT NULL
  UNION SELECT doc_id, blob_hash FROM message_attachments
  UNION SELECT doc_id, blob_hash FROM thread_anchor_frames`;

export class DocUsageStore {
  readonly ttlDays: number;
  readonly timezone: string;
  constructor(
    private readonly db: Database,
    private readonly docs: DocStore,
    private readonly clock: () => string = nowIso,
    ttlDays = DEFAULT_TRASH_TTL_DAYS,
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {
    this.ttlDays = trashTtlDays(ttlDays);
    // Validate an injected zone at construction, never silently fall back.
    activityDate(clock(), timezone);
    this.timezone = timezone;
  }
  private bytes(ids?: string[]): number {
    return this.db
      .query<{ bytes: number }, [string | null]>(`WITH refs AS (${REFERENCES}),
      selected AS (SELECT value AS id FROM json_each(?1)), sizes AS (
        SELECT byte_length AS bytes FROM blobs b WHERE EXISTS (SELECT 1 FROM refs WHERE hash=b.hash)
        AND (?1 IS NULL OR (NOT EXISTS (SELECT 1 FROM refs WHERE hash=b.hash AND doc_id NOT IN (SELECT id FROM selected)) AND NOT EXISTS(SELECT 1 FROM session_assets WHERE blob_hash=b.hash)))
        UNION ALL SELECT length(CAST(patch_body AS BLOB)) FROM doc_versions
        WHERE published_at IS NOT NULL AND patch_body IS NOT NULL
        AND (?1 IS NULL OR doc_id IN (SELECT id FROM selected))
      ) SELECT COALESCE(sum(bytes),0) AS bytes FROM sizes`)
      .get(ids ? JSON.stringify(ids) : null)!.bytes;
  }
  private candidates(asOf: string): GcCandidate[] {
    return this.db
      .query<GcCandidate, [string]>(`SELECT id, title, trashed_at AS trashedAt FROM docs
      WHERE state='trashed' AND purge_after <= ? ORDER BY purge_after, id`)
      .all(asOf);
  }
  stat(window: UsageWindow = "daily"): DocUsage {
    const asOf = this.clock();
    const completeSince = this.db
      .query<{ complete_since: string | null }, []>(
        "SELECT complete_since FROM doc_activity_coverage WHERE id=1",
      )
      .get()!.complete_since;
    const periods = usagePeriods(asOf, this.timezone, window, completeSince);
    // Even the longest fixed window fits within 35 elapsed days across DST.
    const since = new Date(Date.parse(asOf) - 35 * 86400000).toISOString();
    for (const row of this.db
      .query<{ occurred_at: string; metric: ActivityMetric; count: number }, [string, string]>(
        "SELECT * FROM doc_activity WHERE occurred_at >= ? AND occurred_at <= ?",
      )
      .all(since, asOf)) {
      const date = activityDate(row.occurred_at, this.timezone);
      const bucket = periods.find((period) => date >= period.start && date < period.end);
      if (bucket) bucket[row.metric] += row.count;
    }
    const docs = this.db
      .query<DocUsage["docs"], []>(`SELECT count(*) AS total,
      COALESCE(sum(state='active'),0) AS active, COALESCE(sum(state='trashed'),0) AS trashed,
      COALESCE(sum(kind='files'),0) AS files, COALESCE(sum(kind='html'),0) AS html, COALESCE(sum(kind='diff'),0) AS diff FROM docs`)
      .get()!;
    const count = (sql: string) => this.db.query<{ n: number }, []>(sql).get()!.n;
    const gc = this.gc({ dryRun: true });
    return {
      asOf,
      timezone: this.timezone,
      window,
      completeSince,
      docs,
      versions: count("SELECT count(*) AS n FROM doc_versions WHERE published_at IS NOT NULL"),
      conversations: {
        open: count("SELECT count(*) AS n FROM threads WHERE status='open'"),
        resolved: count("SELECT count(*) AS n FROM threads WHERE status='resolved'"),
        comments: count(
          "SELECT (SELECT count(*) FROM comments) + (SELECT count(*) FROM threads) + (SELECT count(*) FROM doc_comments) AS n",
        ),
      },
      contentBytes: this.bytes(),
      gc: {
        ttlDays: this.ttlDays,
        eligibleDocs: gc.candidates.length,
        reclaimableBytes: gc.reclaimableBytes,
      },
      periods,
    };
  }
  gc(value: unknown): DocGcResult {
    const input = requireObject(value, "Garbage collection");
    const ttlDays = input.ttlDays === undefined ? this.ttlDays : trashTtlDays(input.ttlDays);
    if (input.dryRun !== undefined && typeof input.dryRun !== "boolean")
      throw new DocError("dryRun must be a boolean");
    const cutoff = new Date(Date.parse(this.clock()) - ttlDays * 86400000).toISOString();
    const eligible = this.candidates(this.clock()).filter(
      (row) => row.trashedAt <= cutoff || input.ttlDays === undefined,
    );
    let candidates = eligible;
    const skippedIds: string[] = [];
    if (input.candidates !== undefined) {
      if (!Array.isArray(input.candidates) || input.candidates.length > 10000)
        throw new DocError("candidates must be an array of at most 10000 entries");
      const selected = new Map<string, string>();
      for (const item of input.candidates) {
        const row = requireObject(item, "Candidate");
        if (
          typeof row.id !== "string" ||
          !row.id ||
          row.id.length > 200 ||
          typeof row.trashedAt !== "string" ||
          !Number.isFinite(Date.parse(row.trashedAt)) ||
          selected.has(row.id)
        )
          throw new DocError("Invalid or duplicate GC candidate");
        selected.set(row.id, row.trashedAt);
      }
      candidates = eligible.filter((row) => selected.get(row.id) === row.trashedAt);
      const held = new Set(candidates.map((row) => row.id));
      for (const id of selected.keys()) if (!held.has(id)) skippedIds.push(id);
    }
    const result: DocGcResult = {
      dryRun: input.dryRun === true,
      ttlDays,
      cutoff,
      candidates,
      reclaimableBytes: this.bytes(candidates.map((row) => row.id)),
      deletedIds: [],
      skippedIds,
      failures: [],
    };
    if (!result.dryRun)
      for (const candidate of candidates) {
        // Synchronous selection/deletion on the daemon's sole connection leaves
        // no await where restore or a second trash can race this decision.
        try {
          this.docs.delete(candidate.id);
          result.deletedIds.push(candidate.id);
        } catch {
          result.failures.push({ id: candidate.id, error: "Doc deletion failed" });
        }
      }
    return result;
  }
}
