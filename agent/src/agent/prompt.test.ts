import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { COMMANDS } from "../telegram/commands.ts";
import { systemPrompt } from "./prompt.ts";

const TOOLS = [
  "list_items",
  "get_item",
  "get_duplicates",
  "force_sync",
  "cache_status",
  "save_important",
  "list_important",
  "critical_findings",
];

test("the system prompt describes the tools, the report, and never requests a password", () => {
  const prompt = systemPrompt();
  const file = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "system-prompt.md"),
    "utf8",
  ).trim();
  assert.equal(prompt, file);
  assert.match(prompt, /Never ask for, accept, or repeat a password/);
  assert.match(prompt, /If the needed context is not in the chain, say you do not know what the user refers to and do not guess/);
  assert.match(prompt, /include the vault name and masked username, not the id/);
  assert.match(prompt, /Follow the latest user message/);
  assert.match(prompt, /no password field to request/);
  for (const name of TOOLS) assert.match(prompt, new RegExp(`\\b${name}\\b`));
  assert.match(prompt, /🔐 Vault Guardian — Report/);
  assert.match(prompt, /Important: 8/);
  assert.match(prompt, /✅ Important — all good/);
  assert.match(prompt, /⚠️ Critical issues in important items \(1\):/);
  assert.match(prompt, /• Strength: Weak/);
  assert.match(prompt, /• Age: 640 days/);
  assert.match(prompt, /• Recommendation: change/);
  assert.match(prompt, /Age is context, not a finding by itself/);
  assert.match(prompt, /below Strong: Moderate, Weak, or VeryWeak/);
  assert.match(prompt, /Moderate, Weak, and VeryWeak strengths are findings/);
  assert.match(prompt, /save_important with the complete updated list/);
  assert.match(prompt, /Ignore other items/);
  for (const obsolete of ["upsert_important", "delete_important", "allow_weak"]) {
    assert.equal(prompt.includes(obsolete), false, `prompt mentions obsolete ${obsolete}`);
  }
  assert.equal(prompt.includes("pwned_count"), false);
});

test("the system prompt adds no tools and no commands", () => {
  assert.deepEqual(COMMANDS.map((command) => command.command), [
    "report",
    "sync",
    "status",
    "important",
    "forget",
    "start",
    "help",
  ]);
  const prompt = systemPrompt();
  const mentioned = prompt.match(/\/[a-z]+/g) ?? [];
  assert.deepEqual([...new Set(mentioned)].sort(), [
    "/forget",
    "/important",
    "/report",
  ]);
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "important", "tools.ts"), "utf8");
  for (const name of ["save_important", "list_important", "critical_findings"]) {
    assert.match(src, new RegExp(`${name}: tool\\(`));
  }
  assert.equal((src.match(/: tool\(/g) ?? []).length, 3);
});
