// Parsed force_sync and cache_status results. No passwords or raw usernames.

import { z } from "zod";

import { readToolJson, type ToolResult } from "./result.ts";

const syncSchema = z.object({
  synced_at: z.string().min(1, { error: "force_sync returned no sync time" }),
  items_count: z.number().int().nonnegative({ error: "force_sync returned no item count" }),
}, { error: "force_sync returned no sync result" });

export type SyncResult = z.infer<typeof syncSchema>;

const statusSchema = z.object({
  last_sync: z.string().min(1).nullable(),
  cache_age_minutes: z.number().int().nonnegative({ error: "cache_status returned no cache age" }),
  items_in_cache: z.number().int().nonnegative({ error: "cache_status returned no item count" }),
  bw_status: z.enum(["unlocked", "locked", "unauthenticated"], { error: "cache_status has no Bitwarden status" }),
}, { error: "cache_status returned no status" });

export type CacheStatus = z.infer<typeof statusSchema>;

export function syncFromTool(result: ToolResult): SyncResult {
  const parsed = syncSchema.safeParse(readToolJson(result));
  if (parsed.success) return parsed.data;
  throw new Error(parsed.error.issues[0]?.message ?? "force_sync returned no sync result");
}

export function statusFromTool(result: ToolResult): CacheStatus {
  const parsed = statusSchema.safeParse(readToolJson(result));
  if (parsed.success) return parsed.data;
  throw new Error(parsed.error.issues[0]?.message ?? "cache_status returned no status");
}
