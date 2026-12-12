import { z } from "zod";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  moment = count.nullable();
export const TOWER_HEALTH_MAX_BYTES = 64 * 1024;
export const towerHealthSchema = z
  .object({
    reported_at: count,
    transcripts: z
      .object({
        state: z.enum(["disabled", "idle", "syncing", "waiting"]),
        tracked_files: count,
        pending_files: count,
        pending_bytes: count,
        skipped_files: count,
        deleted_files: count,
        last_upload_at: moment,
        last_verified_at: moment,
        issues: z
          .array(
            z
              .object({
                kind: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
                harness: z.string().min(1).max(64),
                path: z.string().min(1).max(1024),
                detected_at: count,
                detail: z.string().max(500).default(""),
              })
              .strict(),
          )
          .max(50),
      })
      .strict(),
  })
  .strict();
export type TowerHealth = z.infer<typeof towerHealthSchema>;
export interface TranscriptSyncStatus {
  files: number;
  bytes: number;
  last_received_at: string | null;
  report: TowerHealth["transcripts"] | null;
  report_received_at: string | null;
}
