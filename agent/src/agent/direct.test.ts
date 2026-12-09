import assert from "node:assert/strict";
import { test } from "node:test";

import { DAILY_PROMPT } from "../schedule/schedule.ts";
import type { CacheStatus, SyncResult } from "../vault/cache.ts";
import { answerDirect, HELP_TEXT } from "./direct.ts";

const SYNCED: SyncResult = { synced_at: "2026-11-29T08:00:00Z", items_count: 247 };
const NEVER: CacheStatus = {
  last_sync: null,
  cache_age_minutes: 0,
  items_in_cache: 0,
  bw_status: "unauthenticated",
};

test("a bare help or start command is the same static text", async () => {
  const calls: string[] = [];
  const actions = {
    sync: async () => {
      calls.push("sync");
      return SYNCED;
    },
    status: async () => {
      calls.push("status");
      return NEVER;
    },
  };
  const help = await answerDirect("/help", actions);
  const start = await answerDirect(" /START@vault_guardian_bot\n", actions);
  assert.equal(help, HELP_TEXT);
  assert.equal(start, HELP_TEXT);
  assert.match(HELP_TEXT, /never sees or asks for a password/);
  assert.equal(/[*_`\[]/.test(HELP_TEXT), false);
  assert.deepEqual(calls, []);
});

test("the matcher accepts only bare direct commands", async () => {
  const accepted = ["/help", "/start", "/START@vault_guardian_bot", "/SYNC", " /status@vault_guardian_bot "];
  const rejected = ["/sync now", "/start now", "please /sync", "/helpful", "/report", "/important", "/forget", "/start@bot"];
  for (const text of accepted) {
    assert.notEqual(await answerDirect(text, unusedActions()), undefined, text);
  }
  for (const text of rejected) {
    assert.equal(await answerDirect(text, unusedActions()), undefined, text);
  }
  assert.equal(await answerDirect(DAILY_PROMPT, unusedActions()), undefined);
  assert.equal(await answerDirect("/report", unusedActions()), undefined);
});

test("sync formats one force_sync result and does not ask for status", async () => {
  let statusCalled = false;
  const text = await answerDirect("/sync", {
    sync: async () => SYNCED,
    status: async () => {
      statusCalled = true;
      return NEVER;
    },
  });
  assert.equal(statusCalled, false);
  assert.equal(text, [
    "Cache refreshed.",
    "Items: 247",
    "Synced at: 2026-11-29T08:00:00Z",
  ].join("\n"));
  assert.equal(/[*_`\[]/.test(text ?? ""), false);
});

test("status formats a never-synced cache and does not sync", async () => {
  let syncCalled = false;
  const text = await answerDirect("/status", {
    sync: async () => {
      syncCalled = true;
      return SYNCED;
    },
    status: async () => NEVER,
  });
  assert.equal(syncCalled, false);
  assert.equal(text, [
    "Cache status",
    "Last sync: never",
    "Age: 0 minutes",
    "Items: 0",
    "Bitwarden: unauthenticated",
  ].join("\n"));
});

test("a tool error throws and does not return partial text", async () => {
  await assert.rejects(
    () => answerDirect("/sync", {
      sync: async () => {
        throw new Error("sync failed");
      },
      status: async () => NEVER,
    }),
    /sync failed/,
  );
  await assert.rejects(
    () => answerDirect("/status", {
      sync: async () => SYNCED,
      status: async () => {
        throw new Error("status failed");
      },
    }),
    /status failed/,
  );
});

function unusedActions() {
  return {
    sync: async () => SYNCED,
    status: async () => NEVER,
  };
}
