import { z } from "zod";
import { wireId } from "./tower-acp.ts";

export const loginApprovalCode = z.string().regex(/^agl_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
export const towerStatus = z
  .object({
    state: z.enum(["none", "same", "other"]),
    origin: z.string().url().max(2048).optional(),
    host_id: wireId.optional(),
  })
  .strict();
export type TowerStatus = z.infer<typeof towerStatus>;
export const cliLoginStart = z
  .object({
    verifier_hash: z.string().regex(/^[a-f0-9]{64}$/),
    device: z
      .object({
        hostname: z.string().trim().min(1).max(160),
        platform: z.string().trim().min(1).max(40),
      })
      .strict(),
    cli: z.boolean(),
    tower: towerStatus.nullable(),
  })
  .strict();
export type CliLoginStart = z.infer<typeof cliLoginStart>;
