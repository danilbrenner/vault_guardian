import assert from "node:assert/strict";
import { test } from "node:test";

import { statusFromTool, syncFromTool } from "./cache.ts";

test("sync and status parse a tool result and reject a bad payload", () => {
  assert.deepEqual(syncFromTool({
    structuredContent: { synced_at: "2026-11-29T08:00:00Z", items_count: 247 },
  }), { synced_at: "2026-11-29T08:00:00Z", items_count: 247 });
  assert.deepEqual(statusFromTool({
    structuredContent: {
      last_sync: null,
      cache_age_minutes: 12,
      items_in_cache: 4,
      bw_status: "unlocked",
    },
  }), {
    last_sync: null,
    cache_age_minutes: 12,
    items_in_cache: 4,
    bw_status: "unlocked",
  });

  assert.throws(() => syncFromTool({ structuredContent: { synced_at: "", items_count: 1 } }), /force_sync/);
  assert.throws(() => statusFromTool({
    structuredContent: { last_sync: null, cache_age_minutes: 0, items_in_cache: 0, bw_status: "asleep" },
  }), /cache_status/);
  assert.throws(() => syncFromTool({ isError: true, content: [{ type: "text", text: "sync failed" }] }), /sync failed/);
});
